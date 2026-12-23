/**
 * Invite/member service (M9 Slice 2). Authority is always derived
 * server-side from the session membership: Owner invites admin /
 * participant / monitor, delegated Admin participant / monitor
 * only, role `owner` never comes from a client, pre-assigned
 * thread grants are Owner-only until ADR-0023. Every manager
 * action passes Gate A (verified TOTP + per-session assurance)
 * and invite mutations Gate B one-shot confirmation (ADR-0028),
 * so inviting anyone always requires a fresh code in place.
 * Nothing here logs email addresses or token material.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import type { IdentityConfig } from './identity-config';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import { IdentityService } from './identity.service';
import {
  type IdentityClock,
  type OrganizationMembership,
} from './identity.types';
import {
  encryptOutboxPayload,
  generateInviteToken,
  hashInviteToken,
  inviteActionUrl,
} from './invite-crypto';
import { canManageInviteRole, parseCreateInvite } from './invite.dto';
import { InviteRateLimiter } from './invite-http';
import type { InviteStore, InviteWithMeta } from './invite-store';
import {
  INVITE_TTL_MS,
  InviteError,
  inviteNotFound,
  inviteRoleForbidden,
  type InviteDto,
  type InviteStatus,
  type MemberDto,
  type MembersDto,
} from './invite.types';
import { MailOutboxService } from './mail-outbox.service';

const HOUR = 3600 * 1000;

@Injectable()
export class InviteService {
  private readonly limiter: InviteRateLimiter;

  constructor(
    private readonly config: IdentityConfig,
    private readonly provider: IdentityProvider,
    private readonly identity: IdentityService,
    private readonly identityStore: IdentityStoreService,
    private readonly store: InviteStore,
    private readonly mailOutbox: MailOutboxService,
    private readonly clock: IdentityClock,
    limiter?: InviteRateLimiter,
  ) {
    this.limiter = limiter ?? new InviteRateLimiter(clock);
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  private async requireManager(session: IdentitySession | null): Promise<{
    session: IdentitySession;
    membership: OrganizationMembership;
  }> {
    const principal = await this.identity.resolvePrincipal(session);
    if (!principal.membership) {
      throw new InviteError(HttpStatus.FORBIDDEN, 'no_membership',
        'No organization membership');
    }
    if (principal.membership.role !== 'owner' &&
        principal.membership.role !== 'admin') {
      throw new InviteError(HttpStatus.FORBIDDEN, 'invite_forbidden',
        'Your role may not manage members');
    }
    if (!principal.gate.ok) {
      throw new InviteError(HttpStatus.FORBIDDEN, principal.gate.code,
        'Step-up required');
    }
    return { session: principal.session, membership: principal.membership };
  }

  private toDto(meta: InviteWithMeta): InviteDto {
    const invite = meta.invite;
    return {
      id: invite.id,
      organizationId: invite.organizationId,
      email: invite.email,
      role: invite.role,
      status: invite.status,
      invitedByUserId: invite.invitedByUserId,
      grantThreadIds: meta.grantThreadIds,
      grantExpiresAt: meta.grantExpiresAt?.toISOString() ?? null,
      mailStatus: meta.mailStatus,
      mailAttempts: meta.mailAttempts,
      delivery: this.config.mailTransport,
      expiresAt: invite.expiresAt.toISOString(),
      acceptedAt: invite.acceptedAt?.toISOString() ?? null,
      createdAt: invite.createdAt.toISOString(),
      updatedAt: invite.updatedAt.toISOString(),
    };
  }

  private mailPayload(token: string): string {
    if (!this.config.outboxKeyring) {
      throw new Error('outbox keyring not configured');
    }
    return encryptOutboxPayload(
      this.config.outboxKeyring,
      inviteActionUrl(this.config.baseUrl, token));
  }

  async createInvite(session: IdentitySession | null, body: unknown): Promise<InviteDto> {
    const { session: actor, membership } = await this.requireManager(session);
    this.limiter.check(`invite-create:${actor.userId}`, 30, HOUR);
    const dto = parseCreateInvite(body, this.now());
    if (!canManageInviteRole(membership.role, dto.role)) {
      throw inviteRoleForbidden();
    }
    if (dto.threadIds.length > 0 && membership.role !== 'owner') {
      throw new InviteError(HttpStatus.FORBIDDEN, 'grant_forbidden',
        'Only the Owner may pre-assign thread grants');
    }
    const existingUser = await this.provider.findUserByEmail(dto.email);
    if (existingUser) {
      const existing = await this.identityStore.getMembership(
        membership.organizationId, existingUser.userId);
      if (existing) {
        throw new InviteError(HttpStatus.CONFLICT, 'already_member',
          'This email is already a member of the organization');
      }
    }
    const token = generateInviteToken();
    const meta = await this.store.createInvite({
      organizationId: membership.organizationId,
      email: dto.email,
      role: dto.role,
      tokenHash: hashInviteToken(token),
      invitedByUserId: actor.userId,
      expiresAt: new Date(this.clock.now() + INVITE_TTL_MS),
      grantThreadIds: dto.threadIds,
      grantExpiresAt: dto.grantExpiresAt,
      outboxPayloadCiphertext: this.mailPayload(token),
      now: this.now(),
    });
    this.mailOutbox.kick();
    return this.toDto(meta);
  }

  async listInvites(
    session: IdentitySession | null, status: InviteStatus | null,
  ): Promise<{ invites: InviteDto[] }> {
    const { membership } = await this.requireManager(session);
    const rows = await this.store.listInvites(
      membership.organizationId, status, this.now());
    return { invites: rows.map((row) => this.toDto(row)) };
  }

  async getInvite(session: IdentitySession | null, inviteId: string): Promise<InviteDto> {
    const { membership } = await this.requireManager(session);
    const meta = await this.store.getInvite(
      membership.organizationId, inviteId, this.now());
    if (!meta) throw inviteNotFound();
    return this.toDto(meta);
  }

  private async manageableInvite(
    session: IdentitySession | null, inviteId: string,
  ): Promise<{ actor: IdentitySession; membership: OrganizationMembership; meta: InviteWithMeta }> {
    const { session: actor, membership } = await this.requireManager(session);
    const meta = await this.store.getInvite(
      membership.organizationId, inviteId, this.now());
    if (!meta) throw inviteNotFound();
    if (!canManageInviteRole(membership.role, meta.invite.role)) {
      throw inviteRoleForbidden();
    }
    return { actor, membership, meta };
  }

  async resendInvite(session: IdentitySession | null, inviteId: string): Promise<InviteDto> {
    const { actor, membership } =
      await this.manageableInvite(session, inviteId);
    this.limiter.check(`invite-resend:${actor.userId}:${inviteId}`, 10, HOUR);
    // No pending/expired branch here: that decision is made
    // atomically in the store under the invite row lock, so an
    // invite crossing expiresAt between the authority read
    // above and the locked mutation still recovers (expired is
    // terminal; resend issues a NEW invite, same email + role,
    // grants not carried over) instead of failing 410.
    const token = generateInviteToken();
    const meta = await this.store.resendInvite({
      organizationId: membership.organizationId,
      inviteId,
      newTokenHash: hashInviteToken(token),
      expiresAt: new Date(this.clock.now() + INVITE_TTL_MS),
      outboxPayloadCiphertext: this.mailPayload(token),
      actorUserId: actor.userId,
      now: this.now(),
    });
    this.mailOutbox.kick();
    return this.toDto(meta);
  }

  async revokeInvite(session: IdentitySession | null, inviteId: string): Promise<InviteDto> {
    const { actor, membership } = await this.manageableInvite(session, inviteId);
    const meta = await this.store.revokeInvite({
      organizationId: membership.organizationId,
      inviteId,
      actorUserId: actor.userId,
      now: this.now(),
    });
    return this.toDto(meta);
  }

  async listMembers(session: IdentitySession | null): Promise<MembersDto> {
    const { session: actor, membership } = await this.requireManager(session);
    const memberships = await this.identityStore.listOrganizationMembers(
      membership.organizationId);
    const users = await this.provider.listUsersByIds(
      memberships.map((m) => m.userId));
    const byId = new Map(users.map((u) => [u.userId, u]));
    const rank = { owner: 0, admin: 1, participant: 2, monitor: 3 } as const;
    const members = memberships.map((m): MemberDto => {
      const user = byId.get(m.userId);
      return {
        userId: m.userId,
        email: user?.email ?? null,
        displayName: user?.displayName ?? null,
        role: m.role,
        status: m.status,
        providers: user?.providers ?? [],
        totpVerified: user?.totpVerified ?? false,
        memberSince: m.createdAt ?? null,
        isSelf: m.userId === actor.userId,
      };
    });
    members.sort((a, b) =>
      rank[a.role] - rank[b.role] ||
      String(a.email).localeCompare(String(b.email)));
    return { members, currentRole: membership.role };
  }
}
