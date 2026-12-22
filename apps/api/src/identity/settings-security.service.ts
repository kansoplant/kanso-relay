/**
 * Settings S3a/S3b service: role policy, rate limit and input
 * parsing for allowlist / audit / system-security under
 * `/identity/settings/*`. Authority is layered as in S2:
 * HumanSessionGuard (cookie session, dual-credential rejection,
 * CSRF, privileged gate) → this service (role matrix + shared
 * 120/min tenant+user rate limit) → store (membership re-read
 * inside the transaction, tenant scoping, audit-first).
 *
 * Role matrix (plan v0.4 §5): allowlist view/add/remove and the
 * kv_ fallback status are Owner-only — Admin neither views nor
 * edits the allowlist; the audit log is readable by Owner and
 * Admin; Participant/Monitor get nothing here.
 */
import { Injectable } from '@nestjs/common';
import { normalizePagination, paginate } from '../common/pagination';
import type { HumanPrincipal } from './human-principal';
import type { IdentityClock, OrganizationRole } from './identity.types';
import { systemClock } from './identity.types';
import { InviteRateLimiter } from './invite-http';
import type { InviteError } from './invite.types';
import {
  SETTINGS_RATE_LIMIT, SETTINGS_RATE_WINDOW_MS,
} from './settings-agents.service';
import {
  parseAddAllowlist, parseAllowlistQuery, parseAuditQuery,
  systemSecurityDto, toSettingsAllowlistDto, toSettingsAuditDto,
} from './settings-security.dto';
import {
  settingsAllowlistForbidden, settingsAuditForbidden,
  settingsSecurityForbidden, type SettingsActor,
  type SettingsSecurityStore,
} from './settings-security-store';

@Injectable()
export class SettingsSecurityService {
  private readonly limiter: InviteRateLimiter;

  constructor(
    private readonly store: SettingsSecurityStore,
    private readonly clock: IdentityClock = systemClock,
    limiter?: InviteRateLimiter,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.limiter = limiter ?? new InviteRateLimiter(clock);
  }

  /** Role check first (lower roles learn nothing), then rate limit. */
  private actor(
    principal: HumanPrincipal, roles: readonly OrganizationRole[],
    forbidden: () => InviteError,
  ): SettingsActor {
    if (!roles.includes(principal.role)) throw forbidden();
    this.limiter.check(
      `settings:${principal.organizationId}:${principal.userId}`,
      SETTINGS_RATE_LIMIT, SETTINGS_RATE_WINDOW_MS,
    );
    return {
      organizationId: principal.organizationId, userId: principal.userId,
    };
  }

  async listAllowlist(
    principal: HumanPrincipal, query: Record<string, unknown>,
  ) {
    const actor = this.actor(
      principal, ['owner'], settingsAllowlistForbidden);
    const filter = parseAllowlistQuery(query);
    const page = normalizePagination(query);
    const { rows, total, senderCounts } =
      await this.store.listAllowlist(actor, filter, page);
    return {
      ...paginate(rows.map(toSettingsAllowlistDto), total, page),
      senderCounts,
    };
  }

  async addAllowlist(principal: HumanPrincipal, body: unknown) {
    const actor = this.actor(
      principal, ['owner'], settingsAllowlistForbidden);
    const input = parseAddAllowlist(body);
    const row = await this.store.addAllowlist(
      actor, input.senderAgentId, input.recipientAgentId);
    return toSettingsAllowlistDto(row);
  }

  async removeAllowlist(
    principal: HumanPrincipal, senderAgentId: string,
    recipientAgentId: string,
  ) {
    const actor = this.actor(
      principal, ['owner'], settingsAllowlistForbidden);
    return this.store.removeAllowlist(
      actor, senderAgentId, recipientAgentId);
  }

  async listAudit(
    principal: HumanPrincipal, query: Record<string, unknown>,
  ) {
    const actor = this.actor(
      principal, ['owner', 'admin'], settingsAuditForbidden);
    const filters = parseAuditQuery(query);
    const page = normalizePagination(query);
    const { rows, total } = await this.store.listAudit(
      actor, filters, page);
    return paginate(rows.map(toSettingsAuditDto), total, page);
  }

  /** S3b read-only: status from env, never a mutation (plan §3). */
  async systemSecurity(principal: HumanPrincipal) {
    const actor = this.actor(
      principal, ['owner'], settingsSecurityForbidden);
    await this.store.assertRole(
      actor, ['owner'], settingsSecurityForbidden);
    return systemSecurityDto(this.env, this.clock.now());
  }
}
