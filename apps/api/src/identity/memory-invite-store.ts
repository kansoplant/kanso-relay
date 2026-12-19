/**
 * Memory invite store (tests only). Promise-chain mutex mirrors
 * PgInviteStore row-lock semantics; seeded threads, cross-tenant
 * ids are a non-disclosing 404, same as PostgreSQL.
 */
import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  alreadyPending,
  inviteAudit,
  threadNotFound,
  type AcceptOutcome,
  type CreateInviteInput,
  type InviteStore,
  type InviteWithMeta,
} from './invite-store';
import {
  InviteError,
  assertInvitePending,
  inviteEmailMismatch,
  inviteNotFound,
  type InviteAuditRecord,
  type InviteGrantRecord,
  type InviteRecord,
  type InviteStatus,
  type MailOutboxRecord,
} from './invite.types';
import { normalizeEmail } from './identity.types';
import {
  buildSeedThreadMeta, type ActivatedGrant, type SeedThreadMeta,
} from './memory-invite-seed';

interface Binding {
  id: string; inviteId: string; secretHash: string;
  expiresAt: Date; consumedAt: Date | null;
}

export class MemoryInviteStore implements InviteStore {
  readonly kind = 'memory' as const;
  private invites = new Map<string, InviteRecord>();
  private grants: InviteGrantRecord[] = [];
  private outbox: MailOutboxRecord[] = [];
  private bindings: Binding[] = [];
  private threads = new Map<string, string>(); // threadId -> orgId
  readonly threadMeta = new Map<string, SeedThreadMeta>();
  private audits: InviteAuditRecord[] = [];
  private chain: Promise<unknown> = Promise.resolve();
  readonly activatedGrants: ActivatedGrant[] = [];

  seedThread(
    organizationId: string,
    threadId: string = randomUUID(),
    meta?: Partial<SeedThreadMeta>,
  ): string {
    this.threads.set(threadId, organizationId);
    this.threadMeta.set(threadId, buildSeedThreadMeta(meta));
    return threadId;
  }

  threadOrganization(threadId: string): string | null {
    return this.threads.get(threadId) ?? null;
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  auditLog(): InviteAuditRecord[] {
    return [...this.audits];
  }

  inviteRows(): InviteRecord[] {
    return [...this.invites.values()].map((i) => ({ ...i }));
  }

  outboxRows(): MailOutboxRecord[] {
    return this.outbox.map((m) => ({ ...m }));
  }

  private meta(invite: InviteRecord): InviteWithMeta {
    const grants = this.grants.filter((g) => g.inviteId === invite.id);
    const mail = [...this.outbox]
      .filter((m) => m.inviteId === invite.id)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    return {
      invite: { ...invite },
      grantThreadIds: grants.map((g) => g.threadId),
      grantExpiresAt: grants[0]?.expiresAt ?? null,
      mailStatus: mail?.status ?? null,
      mailAttempts: mail?.attempts ?? 0,
    };
  }

  /** Lazy expiry transition + grant/outbox cleanup + audit. */
  private expireIfStale(invite: InviteRecord, now: Date): void {
    if (invite.status !== 'pending' || invite.expiresAt.getTime() > now.getTime()) return;
    invite.status = 'expired';
    invite.updatedAt = now;
    this.grants = this.grants.filter((g) => g.inviteId !== invite.id);
    this.cancelMail(invite.id, now);
    this.audits.push(inviteAudit(invite, 'system', 'identity.invite_expired', { role: invite.role }, now));
  }

  private cancelMail(inviteId: string, now: Date): void {
    for (const mail of this.outbox) {
      if (mail.inviteId === inviteId && (mail.status === 'pending' || mail.status === 'sending')) {
        mail.status = 'cancelled';
        mail.payloadCiphertext = null;
        mail.updatedAt = now;
      }
    }
  }

  private addMail(invite: InviteRecord, payload: string, now: Date): void {
    this.outbox.push({
      id: randomUUID(), organizationId: invite.organizationId,
      inviteId: invite.id, kind: 'invite', recipientEmail: invite.email,
      payloadCiphertext: payload, status: 'pending', attempts: 0,
      maxAttempts: 5, nextAttemptAt: now, lastErrorCode: null,
      createdAt: now, updatedAt: now, sentAt: null,
    });
  }

  async createInvite(input: CreateInviteInput): Promise<InviteWithMeta> {
    return this.runExclusive(async () => this.createInviteLocked(input));
  }

  /** Caller holds the mutex (create, or resend-expired recovery). */
  private createInviteLocked(input: CreateInviteInput): InviteWithMeta {
    for (const threadId of input.grantThreadIds) {
      if (this.threads.get(threadId) !== input.organizationId) throw threadNotFound();
    }
    for (const invite of this.invites.values()) {
      if (invite.organizationId === input.organizationId && invite.email === input.email) {
        this.expireIfStale(invite, input.now);
        if (invite.status === 'pending') throw alreadyPending(invite.id);
      }
    }
    const invite: InviteRecord = {
      id: randomUUID(), organizationId: input.organizationId,
      email: input.email, role: input.role, tokenHash: input.tokenHash,
      invitedByUserId: input.invitedByUserId, status: 'pending',
      expiresAt: input.expiresAt, acceptedAt: null, acceptedUserId: null,
      createdAt: input.now, updatedAt: input.now,
    };
    this.invites.set(invite.id, invite);
    for (const threadId of input.grantThreadIds) {
      this.grants.push({
        inviteId: invite.id, organizationId: invite.organizationId,
        threadId, expiresAt: input.grantExpiresAt,
      });
    }
    this.addMail(invite, input.outboxPayloadCiphertext, input.now);
    this.audits.push(inviteAudit(invite, `human:${input.invitedByUserId}`,
      'identity.invite_created',
      { role: invite.role, grantCount: input.grantThreadIds.length }, input.now));
    return this.meta(invite);
  }

  async listInvites(orgId: string, status: InviteStatus | null, now: Date): Promise<InviteWithMeta[]> {
    return this.runExclusive(async () => {
      const rows = [...this.invites.values()].filter((i) => i.organizationId === orgId);
      for (const invite of rows) this.expireIfStale(invite, now);
      return rows
        .filter((i) => status === null || i.status === status)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((i) => this.meta(i));
    });
  }

  async getInvite(orgId: string, inviteId: string, now: Date): Promise<InviteWithMeta | null> {
    return this.runExclusive(async () => {
      const invite = this.invites.get(inviteId);
      if (!invite || invite.organizationId !== orgId) return null;
      this.expireIfStale(invite, now);
      return this.meta(invite);
    });
  }

  private lockedInvite(orgId: string, inviteId: string, now: Date): InviteRecord {
    const invite = this.invites.get(inviteId);
    if (!invite || invite.organizationId !== orgId) throw inviteNotFound();
    this.expireIfStale(invite, now);
    return invite;
  }

  async resendInvite(input: Parameters<InviteStore['resendInvite']>[0]): Promise<InviteWithMeta> {
    return this.runExclusive(async () => {
      const invite = this.lockedInvite(input.organizationId, input.inviteId, input.now);
      if (invite.status === 'expired' && invite.role === 'monitor') {
        throw new InviteError(HttpStatus.CONFLICT,
          'monitor_grant_required',
          'Re-invite this monitor with at least one thread grant');
      }
      if (invite.status === 'expired') {
        // Boundary recovery under the mutex with the mutation
        // clock (mirrors PgInviteStore): expired is terminal,
        // issue a NEW invite, grants not carried over.
        return this.createInviteLocked({
          organizationId: invite.organizationId,
          email: invite.email,
          role: invite.role,
          tokenHash: input.newTokenHash,
          invitedByUserId: input.actorUserId,
          expiresAt: input.expiresAt,
          grantThreadIds: [],
          grantExpiresAt: null,
          outboxPayloadCiphertext: input.outboxPayloadCiphertext,
          now: input.now,
        });
      }
      assertInvitePending(invite, input.now);
      invite.tokenHash = input.newTokenHash;
      invite.expiresAt = input.expiresAt;
      invite.updatedAt = input.now;
      this.bindings = this.bindings.filter((b) => b.inviteId !== invite.id);
      this.cancelMail(invite.id, input.now);
      this.addMail(invite, input.outboxPayloadCiphertext, input.now);
      this.audits.push(inviteAudit(invite, `human:${input.actorUserId}`,
        'identity.invite_resent', { role: invite.role }, input.now));
      return this.meta(invite);
    });
  }

  async revokeInvite(input: Parameters<InviteStore['revokeInvite']>[0]): Promise<InviteWithMeta> {
    return this.runExclusive(async () => {
      const invite = this.lockedInvite(input.organizationId, input.inviteId, input.now);
      if (invite.status === 'accepted') assertInvitePending(invite, input.now);
      if (invite.status === 'pending') {
        invite.status = 'revoked';
        invite.updatedAt = input.now;
        this.grants = this.grants.filter((g) => g.inviteId !== invite.id);
        this.bindings = this.bindings.filter((b) => b.inviteId !== invite.id);
        this.cancelMail(invite.id, input.now);
        this.audits.push(inviteAudit(invite, `human:${input.actorUserId}`,
          'identity.invite_revoked', { role: invite.role }, input.now));
      }
      return this.meta(invite);
    });
  }

  async findByTokenHash(tokenHash: string, now: Date): Promise<InviteRecord | null> {
    return this.runExclusive(async () => {
      const invite = [...this.invites.values()].find((i) => i.tokenHash === tokenHash);
      if (!invite) return null;
      this.expireIfStale(invite, now);
      return { ...invite };
    });
  }

  /** Shared accept transition; caller holds the mutex. */
  private finalizeAccept(
    invite: InviteRecord, userId: string,
    existingRole: AcceptOutcome['membershipRole'] | null,
    method: 'password' | 'google', now: Date,
  ): AcceptOutcome {
    const grants = this.grants.filter((g) => g.inviteId === invite.id);
    for (const grant of grants) {
      const active = this.activatedGrants.some((g) =>
        g.organizationId === invite.organizationId && g.userId === userId &&
        g.threadId === grant.threadId && g.revokedAt === null);
      if (!active) {
        this.activatedGrants.push({
          id: randomUUID(),
          organizationId: invite.organizationId, userId,
          threadId: grant.threadId, expiresAt: grant.expiresAt,
          grantedByUserId: invite.invitedByUserId,
          reason: null, revokedAt: null, revokedByUserId: null,
          createdAt: now,
        });
      }
    }
    this.grants = this.grants.filter((g) => g.inviteId !== invite.id);
    this.bindings = this.bindings.filter((b) => b.inviteId !== invite.id);
    this.cancelMail(invite.id, now);
    invite.status = 'accepted';
    invite.acceptedAt = now;
    invite.acceptedUserId = userId;
    invite.updatedAt = now;
    this.audits.push(inviteAudit(invite, `human:${userId}`,
      'identity.invite_accepted',
      { role: invite.role, method, grantCount: grants.length }, now));
    return {
      invite: { ...invite }, userId,
      membershipRole: existingRole === 'owner' ? 'owner' : invite.role,
      grantCount: grants.length,
    };
  }

  async acceptPassword(input: Parameters<InviteStore['acceptPassword']>[0]) {
    return this.runExclusive(async () => {
      const invite = [...this.invites.values()].find((i) => i.tokenHash === input.tokenHash);
      if (!invite) throw inviteNotFound();
      this.expireIfStale(invite, input.now);
      assertInvitePending(invite, input.now);
      if (input.expectedEmail !== null &&
          normalizeEmail(input.expectedEmail) !== invite.email) {
        throw inviteEmailMismatch();
      }
      const { userId, created } = await input.createUser(null, { ...invite });
      try {
        const existingRole = await input.existingRole(invite.organizationId);
        return { ...this.finalizeAccept(invite, userId, existingRole, 'password', input.now), createdUser: created };
      } catch (error) {
        if (created) throw Object.assign(error as Error, { createdUserId: userId });
        throw error;
      }
    });
  }

  async createBinding(input: Parameters<InviteStore['createBinding']>[0]) {
    return this.runExclusive(async () => {
      const invite = [...this.invites.values()].find((i) => i.tokenHash === input.tokenHash);
      if (!invite) throw inviteNotFound();
      this.expireIfStale(invite, input.now);
      assertInvitePending(invite, input.now);
      const binding: Binding = {
        id: randomUUID(), inviteId: invite.id, secretHash: input.secretHash,
        expiresAt: input.expiresAt, consumedAt: null,
      };
      this.bindings.push(binding);
      this.audits.push(inviteAudit(invite, 'system',
        'identity.invite_google_start', { role: invite.role }, input.now));
      return { invite: { ...invite }, bindingId: binding.id };
    });
  }

  async acceptGoogle(input: Parameters<InviteStore['acceptGoogle']>[0]): Promise<AcceptOutcome> {
    return this.runExclusive(async () => {
      const binding = this.bindings.find((b) => b.secretHash === input.bindingSecretHash);
      if (!binding || binding.consumedAt !== null ||
          binding.expiresAt.getTime() <= input.now.getTime()) {
        throw new InviteError(HttpStatus.GONE, 'invite_binding_expired',
          'Invite sign-in link has expired; start again from the invite');
      }
      const invite = this.invites.get(binding.inviteId);
      if (!invite) throw inviteNotFound();
      this.expireIfStale(invite, input.now);
      assertInvitePending(invite, input.now);
      if (normalizeEmail(input.sessionEmail) !== invite.email) {
        throw inviteEmailMismatch();
      }
      binding.consumedAt = input.now;
      const existingRole = await input.existingRole(invite.organizationId);
      return this.finalizeAccept(invite, input.sessionUserId, existingRole, 'google', input.now);
    });
  }

  async claimDueMail(now: Date, limit: number): Promise<MailOutboxRecord[]> {
    return this.runExclusive(async () => {
      for (const mail of this.outbox) {
        if (mail.status === 'sending' && mail.nextAttemptAt.getTime() <= now.getTime() &&
            mail.attempts >= mail.maxAttempts) {
          mail.status = 'failed'; mail.payloadCiphertext = null;
          mail.lastErrorCode = 'mail_attempts_exhausted'; mail.updatedAt = now;
        }
      }
      const due = this.outbox
        .filter((m) => (m.status === 'pending' || m.status === 'sending') &&
          m.nextAttemptAt.getTime() <= now.getTime() && m.attempts < m.maxAttempts)
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
        .slice(0, limit);
      for (const mail of due) {
        mail.status = 'sending';
        mail.attempts += 1;
        mail.nextAttemptAt = new Date(now.getTime() + 10 * 60 * 1000);
        mail.updatedAt = now;
      }
      return due.map((m) => ({ ...m }));
    });
  }

  async completeMail(input: Parameters<InviteStore['completeMail']>[0]): Promise<void> {
    return this.runExclusive(async () => {
      const mail = this.outbox.find((m) => m.id === input.id);
      if (!mail || mail.status === 'cancelled') return;
      mail.updatedAt = input.now;
      if (input.sent) {
        mail.status = 'sent'; mail.sentAt = input.now;
        mail.payloadCiphertext = null; mail.lastErrorCode = null;
      } else if (input.nextAttemptAt !== null) {
        mail.status = 'pending'; mail.nextAttemptAt = input.nextAttemptAt;
        mail.lastErrorCode = input.errorCode;
      } else {
        mail.status = 'failed'; mail.payloadCiphertext = null;
        mail.lastErrorCode = input.errorCode;
        const invite = this.invites.get(mail.inviteId);
        if (invite) {
          this.audits.push(inviteAudit(invite, 'system',
            'identity.invite_mail_failed', { role: invite.role }, input.now));
        }
      }
    });
  }
}
