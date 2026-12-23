/**
 * Settings S4 service: personal profile + own-account security
 * (display name, password change, TOTP disable, backup-code
 * regeneration) under `/identity/settings/profile/*`.
 *
 * Threat model (full text: docs/m9/settings-s4-profile-security.md):
 * - Identity comes only from the cookie-session principal; bodies
 *   are strict and carry no userId/tenant/role, so cross-user and
 *   cross-tenant mutation have no input to abuse. Membership is
 *   re-read before every sensitive mutation; a role/status change
 *   since the guard ran fails closed as step-up-required.
 * - Sensitive mutations require Gate B one-shot action-bound
 *   confirmation whenever TOTP is verified (SensitiveActionGuard,
 *   ADR-0028; Owner/Admin already pass Gate A, Participant/
 *   Monitor with TOTP get the same bar here). Password accounts
 *   must also present the current password (library re-checks);
 *   passwordless Google-only accounts rely on session + the
 *   in-place code confirmation.
 * - Password change always revokes other sessions and rotates
 *   the current one; TOTP disable revokes other sessions too.
 *   Both clear Gate A assurance everywhere, so a hijacked session
 *   cannot keep authority after the credential/factor changes.
 *   Owner/Admin disabling TOTP lands in enroll-only until
 *   re-enrollment (gate), never in a TOTP-less privileged state.
 * - One shared 120/min tenant+user Settings budget plus a tighter
 *   10/min per-user budget on sensitive mutations (password
 *   guessing / backup-code churn), 429 + Retry-After, no mutation
 *   runs past the limit.
 * - Audit is metadata-only (action, via, method, counts) — never
 *   passwords, codes, TOTP secrets or session tokens. Backup
 *   codes return exactly once in the regeneration response.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import type { HumanPrincipal } from './human-principal';
import type {
  AccountMutationResult, IdentityProvider, ProfileSecurityState,
} from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import type { IdentityAuditPort } from './identity.service';
import {
  isPrivilegedRole, systemClock, type IdentityClock,
} from './identity.types';
import { InviteRateLimiter } from './invite-http';
import { InviteError } from './invite.types';
import {
  SETTINGS_RATE_LIMIT, SETTINGS_RATE_WINDOW_MS,
} from './settings-agents.service';
import {
  parseChangePassword, parseTotpAction, parseUpdateDisplayName,
  type SettingsProfileDto,
} from './settings-profile.dto';

export const PROFILE_SENSITIVE_RATE_LIMIT = 10;
export const PROFILE_SENSITIVE_RATE_WINDOW_MS = 60_000;

type Headers = Record<string, string | string[] | undefined>;

export interface ProfileMutationOutcome<T> {
  data: T;
  setCookies: string[];
}

function profileError(
  status: HttpStatus, code: string, message: string,
): InviteError {
  return new InviteError(status, code, message);
}

@Injectable()
export class SettingsProfileService {
  private readonly limiter: InviteRateLimiter;

  constructor(
    private readonly provider: IdentityProvider,
    private readonly identityStore: IdentityStoreService,
    private readonly audit: IdentityAuditPort | null = null,
    clock: IdentityClock = systemClock,
    limiter?: InviteRateLimiter,
  ) {
    this.limiter = limiter ?? new InviteRateLimiter(clock);
  }

  /** Shared Settings budget, same bucket as S2/S3 endpoints. */
  private checkBudget(principal: HumanPrincipal): void {
    this.limiter.check(
      `settings:${principal.organizationId}:${principal.userId}`,
      SETTINGS_RATE_LIMIT, SETTINGS_RATE_WINDOW_MS,
    );
  }

  private checkSensitiveBudget(principal: HumanPrincipal): void {
    this.limiter.check(
      `settings-profile-sensitive:${principal.userId}`,
      PROFILE_SENSITIVE_RATE_LIMIT, PROFILE_SENSITIVE_RATE_WINDOW_MS,
    );
  }

  private async state(
    principal: HumanPrincipal,
  ): Promise<ProfileSecurityState> {
    const state = await this.provider.getProfileSecurityState(
      principal.userId);
    if (!state) {
      throw profileError(
        HttpStatus.NOT_FOUND, 'profile_not_found', 'Not found');
    }
    return state;
  }

  async getProfile(
    principal: HumanPrincipal,
  ): Promise<SettingsProfileDto> {
    this.checkBudget(principal);
    return this.profileDto(principal, await this.state(principal));
  }

  private profileDto(
    principal: HumanPrincipal, state: ProfileSecurityState,
    displayName: string | null = principal.displayName,
  ): SettingsProfileDto {
    return {
      userId: principal.userId,
      displayName,
      email: principal.email,
      emailVerified: state.emailVerified,
      role: principal.role,
      organizationId: principal.organizationId,
      hasPassword: state.hasPassword,
      providers: state.providers,
      totpVerified: state.totpVerified,
      totpRequired: isPrivilegedRole(principal.role),
    };
  }

  async updateDisplayName(
    principal: HumanPrincipal, headers: Headers, body: unknown,
  ): Promise<ProfileMutationOutcome<SettingsProfileDto>> {
    this.checkBudget(principal);
    const { displayName } = parseUpdateDisplayName(body);
    const result = await this.provider.updateDisplayName(
      headers, displayName);
    this.assertOk(result);
    await this.record(principal, 'identity.profile_update', {
      via: 'settings-profile',
    });
    return {
      data: this.profileDto(
        principal, await this.state(principal), displayName),
      setCookies: result.setCookies,
    };
  }

  async changePassword(
    principal: HumanPrincipal, headers: Headers, body: unknown,
  ): Promise<ProfileMutationOutcome<{ changed: true }>> {
    this.checkBudget(principal);
    this.checkSensitiveBudget(principal);
    const input = parseChangePassword(body);
    const state = await this.requireSensitive(principal);
    if (!state.hasPassword) {
      throw profileError(
        HttpStatus.CONFLICT, 'profile_no_password',
        'This account has no password to change');
    }
    const result = await this.provider.changePassword(
      headers, input.currentPassword, input.newPassword);
    this.assertOk(result, 'currentPassword');
    // Library revoked every other session and rotated this one;
    // Gate A assurance dies with the old credential everywhere.
    this.identityStore.sessionGate.clearUserAssurance(principal.userId);
    await this.record(principal, 'identity.password_change', {
      via: 'settings-profile', revokedOtherSessions: true,
    });
    return { data: { changed: true }, setCookies: result.setCookies };
  }

  async disableTotp(
    principal: HumanPrincipal, headers: Headers, body: unknown,
  ): Promise<ProfileMutationOutcome<{
    totpVerified: false; totpRequired: boolean;
  }>> {
    this.checkBudget(principal);
    this.checkSensitiveBudget(principal);
    const input = parseTotpAction(body);
    const state = await this.requireSensitive(principal);
    if (!state.totpVerified) {
      throw profileError(
        HttpStatus.CONFLICT, 'profile_totp_not_enabled',
        'Two-factor authentication is not enabled');
    }
    this.requirePasswordIfCredential(state, input.password);
    const result = await this.provider.disableTotp(
      headers, state.hasPassword ? input.password : undefined);
    this.assertOk(result, 'password');
    // Evict other devices and every proof: after the factor is
    // gone, no pre-disable session keeps authority. The library
    // rotated the current session, so resolve the new id from
    // Set-Cookie and spare exactly that one; Owner/Admin are
    // enroll-only from the next request until they re-enroll.
    const rotated = result.setCookies.length > 0
      ? await this.provider.getSession({
          cookie: result.setCookies
            .map((c) => c.split(';')[0]).join('; '),
        }).catch(() => null)
      : null;
    await this.provider.revokeOtherSessions(
      principal.userId,
      rotated?.userId === principal.userId
        ? rotated.sessionId
        : principal.sessionId,
    ).catch(() => 0);
    this.identityStore.sessionGate.clearUserAssurance(principal.userId);
    await this.record(principal, 'identity.totp_disable', {
      via: 'settings-profile',
      method: state.hasPassword ? 'password' : 'passwordless',
      totpRequired: isPrivilegedRole(principal.role),
    });
    return {
      data: {
        totpVerified: false,
        totpRequired: isPrivilegedRole(principal.role),
      },
      setCookies: result.setCookies,
    };
  }

  async regenerateBackupCodes(
    principal: HumanPrincipal, headers: Headers, body: unknown,
  ): Promise<ProfileMutationOutcome<{ backupCodes: string[] }>> {
    this.checkBudget(principal);
    this.checkSensitiveBudget(principal);
    const input = parseTotpAction(body);
    const state = await this.requireSensitive(principal);
    if (!state.totpVerified) {
      throw profileError(
        HttpStatus.CONFLICT, 'profile_totp_not_enabled',
        'Two-factor authentication is not enabled');
    }
    this.requirePasswordIfCredential(state, input.password);
    const result = await this.provider.regenerateBackupCodes(
      headers, state.hasPassword ? input.password : undefined);
    this.assertOk(result, 'password');
    // Factor unchanged and Gate B just proved it: assurance
    // follows the session if the library rotated it.
    if (result.setCookies.length > 0) {
      const rotated = await this.provider.getSession({
        cookie: result.setCookies
          .map((c) => c.split(';')[0]).join('; '),
      }).catch(() => null);
      if (rotated?.userId === principal.userId) {
        this.identityStore.sessionGate.migrateSession(
          principal.sessionId, rotated.sessionId);
      }
    }
    const backupCodes = result.backupCodes ?? [];
    await this.record(principal, 'identity.backup_codes_regenerate', {
      via: 'settings-profile',
      method: state.hasPassword ? 'password' : 'passwordless',
      backupCodeCount: backupCodes.length,
    });
    return { data: { backupCodes }, setCookies: result.setCookies };
  }

  /**
   * Membership re-read before a sensitive mutation (Gate B
   * confirmation itself is enforced by SensitiveActionGuard
   * before the controller). Returns the account security state.
   */
  private async requireSensitive(
    principal: HumanPrincipal,
  ): Promise<ProfileSecurityState> {
    const membership = await this.identityStore.getMembership(
      principal.organizationId, principal.userId);
    if (!membership || membership.status !== 'active' ||
        membership.role !== principal.role) {
      throw profileError(
        HttpStatus.FORBIDDEN, 'step_up_required', 'Step-up required');
    }
    return this.state(principal);
  }

  private requirePasswordIfCredential(
    state: ProfileSecurityState, password: string | undefined,
  ): void {
    if (state.hasPassword && !password) {
      throw profileError(
        HttpStatus.UNPROCESSABLE_ENTITY, 'profile_password_required',
        'Current password is required');
    }
  }

  /** Map library failures to stable codes; never echo secrets. */
  private assertOk(
    result: AccountMutationResult, passwordField = 'password',
  ): void {
    if (result.ok) return;
    if (result.code === 'INVALID_PASSWORD' ||
        result.code === 'invalid_password') {
      throw new InviteError(
        HttpStatus.UNPROCESSABLE_ENTITY, 'profile_password_rejected',
        'Current password is incorrect', { field: passwordField });
    }
    if (result.status === 401 || result.status === 403) {
      throw profileError(
        HttpStatus.FORBIDDEN, 'step_up_required', 'Step-up required');
    }
    if (result.code === 'CREDENTIAL_ACCOUNT_NOT_FOUND') {
      throw profileError(
        HttpStatus.CONFLICT, 'profile_no_password',
        'This account has no password to change');
    }
    throw profileError(
      HttpStatus.BAD_REQUEST, 'profile_action_rejected',
      'The account action was rejected');
  }

  private async record(
    principal: HumanPrincipal, action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit?.record({
      tenantId: principal.organizationId,
      actor: `human:${principal.userId}`,
      action,
      targetType: 'user',
      targetId: principal.userId,
      metadata,
    }).catch(() => undefined);
  }
}
