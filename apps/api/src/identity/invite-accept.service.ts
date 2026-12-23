/**
 * Invite acceptance service (M9 Slice 2): preview, password
 * accept, and the Google accept flow. Password acceptance is one
 * transaction across library + Relay tables on PostgreSQL (the
 * adapter writes user/account on the acceptance connection);
 * memory mode compensates a created user on Relay failure.
 * Google acceptance is bound server-side: a one-time binding
 * (HttpOnly cookie, hash stored, 10-minute TTL) created only
 * after a pending token is presented, consumed atomically with
 * acceptance, and the OAuth session email must match the invited
 * email exactly. Nothing here logs email or token material.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import type { IdentityConfig } from './identity-config';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import type {
  IdentityClock,
  OrganizationMembership,
} from './identity.types';
import { generateInviteToken, hashInviteToken } from './invite-crypto';
import { parseAcceptPassword, parseTokenBody } from './invite.dto';
import { InviteRateLimiter } from './invite-http';
import type { InviteStore } from './invite-store';
import {
  INVITE_BINDING_TTL_MS,
  InviteError,
  assertInvitePending,
  inviteNotFound,
} from './invite.types';

const TEN_MINUTES = 10 * 60 * 1000;

@Injectable()
export class InviteAcceptService {
  private readonly limiter: InviteRateLimiter;

  constructor(
    private readonly config: IdentityConfig,
    private readonly provider: IdentityProvider,
    private readonly identityStore: IdentityStoreService,
    private readonly store: InviteStore,
    private readonly clock: IdentityClock,
    limiter?: InviteRateLimiter,
  ) {
    this.limiter = limiter ?? new InviteRateLimiter(clock);
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  async previewInvite(body: unknown, ip: string) {
    this.limiter.check(`invite-accept:${ip}`, 20, TEN_MINUTES);
    const { token } = parseTokenBody(body);
    const invite = await this.store.findByTokenHash(
      hashInviteToken(token), this.now());
    if (!invite) throw inviteNotFound();
    assertInvitePending(invite, this.now());
    return {
      email: invite.email,
      role: invite.role,
      organizationId: invite.organizationId,
      status: invite.status,
      expiresAt: invite.expiresAt.toISOString(),
      googleAvailable: this.config.oauthProviderId !== null,
    };
  }

  private async existingRole(organizationId: string, email: string) {
    const user = await this.provider.findUserByEmail(email);
    if (!user) return null;
    const membership = await this.identityStore.getMembership(
      organizationId, user.userId);
    return membership?.role ?? null;
  }

  private async syncAcceptedMembership(
    organizationId: string, userId: string,
    role: OrganizationMembership['role'],
  ): Promise<void> {
    // PostgreSQL acceptance already wrote the membership in-tx;
    // memory mode mirrors it into the identity store for the gate.
    if (this.store.kind === 'memory') {
      await this.identityStore.upsertMembership({
        organizationId, userId, role, status: 'active',
        createdAt: this.now().toISOString(),
      });
    }
    this.identityStore.sessionGate.clearUserAssurance(userId);
  }

  async acceptPassword(body: unknown, ip: string) {
    this.limiter.check(`invite-accept:${ip}`, 20, TEN_MINUTES);
    const dto = parseAcceptPassword(body);
    const tokenHash = hashInviteToken(dto.token);
    const invite = await this.store.findByTokenHash(tokenHash, this.now());
    if (!invite) throw inviteNotFound();
    assertInvitePending(invite, this.now());
    const existingRole = (organizationId: string) =>
      this.existingRole(organizationId, invite.email);
    let outcome;
    try {
      outcome = await this.store.acceptPassword({
        tokenHash,
        expectedEmail: dto.email,
        now: this.now(),
        existingRole,
        createUser: (handle, locked) => this.provider.createInvitedUserTx(
          handle, {
            email: locked.email,
            displayName: dto.displayName ?? locked.email.split('@')[0],
            password: dto.password,
          }),
      });
    } catch (error) {
      const createdUserId = (error as { createdUserId?: string }).createdUserId;
      if (createdUserId) {
        await this.provider.rollbackCreatedUser(createdUserId).catch(() => undefined);
      }
      throw error;
    }
    await this.syncAcceptedMembership(
      outcome.invite.organizationId, outcome.userId, outcome.membershipRole);
    const signIn = await this.provider.signInWithPassword(
      outcome.invite.email, dto.password).catch(() => null);
    return {
      accepted: true,
      organizationId: outcome.invite.organizationId,
      role: outcome.membershipRole,
      grantCount: outcome.grantCount,
      signedIn: signIn !== null,
      setCookies: signIn?.setCookies ?? [],
    };
  }

  async googleStart(body: unknown, ip: string) {
    this.limiter.check(`invite-accept:${ip}`, 20, TEN_MINUTES);
    if (!this.config.oauthProviderId) {
      throw new InviteError(HttpStatus.FORBIDDEN, 'google_not_available',
        'Google sign-in is not configured');
    }
    const { token } = parseTokenBody(body);
    const bindingSecret = generateInviteToken();
    const { invite } = await this.store.createBinding({
      tokenHash: hashInviteToken(token),
      secretHash: hashInviteToken(bindingSecret),
      expiresAt: new Date(this.clock.now() + INVITE_BINDING_TTL_MS),
      now: this.now(),
    });
    // Pre-create the account (no credential, no membership = no
    // authority) so the invite-only Google callback can link the
    // exact invited email; acceptance still needs the binding.
    await this.provider.createInvitedUser({
      email: invite.email,
      displayName: invite.email.split('@')[0],
    });
    return {
      bindingSecret,
      providerId: this.config.oauthProviderId,
      email: invite.email,
      role: invite.role,
      bindingExpiresInSeconds: INVITE_BINDING_TTL_MS / 1000,
    };
  }

  async googleComplete(
    session: IdentitySession | null, bindingSecret: string | null, ip: string,
  ) {
    this.limiter.check(`invite-accept:${ip}`, 20, TEN_MINUTES);
    if (!session) {
      throw new InviteError(HttpStatus.UNAUTHORIZED, 'authentication_required',
        'Authentication required');
    }
    if (!bindingSecret) {
      throw new InviteError(HttpStatus.GONE, 'invite_binding_expired',
        'Invite sign-in link has expired; start again from the invite');
    }
    const outcome = await this.store.acceptGoogle({
      bindingSecretHash: hashInviteToken(bindingSecret),
      sessionUserId: session.userId,
      sessionEmail: session.email,
      // Owner-downgrade guard for memory mode; PostgreSQL
      // recomputes the resulting role in SQL inside the tx.
      existingRole: async (organizationId) => {
        const membership = await this.identityStore.getMembership(
          organizationId, session.userId);
        return membership?.role ?? null;
      },
      now: this.now(),
    });
    await this.syncAcceptedMembership(
      outcome.invite.organizationId, outcome.userId, outcome.membershipRole);
    return {
      accepted: true,
      organizationId: outcome.invite.organizationId,
      role: outcome.membershipRole,
      grantCount: outcome.grantCount,
    };
  }
}
