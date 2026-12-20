/**
 * Invite store contract (Slice 2). Two implementations with the
 * same state-machine semantics:
 *  - PgInviteStore: every mutation is one DB transaction; invite
 *    rows are locked FOR UPDATE, uniqueness is enforced by partial
 *    indexes, mail claiming uses SKIP LOCKED.
 *  - MemoryInviteStore: tests only; a mutex serializes mutations
 *    so concurrent calls observe the same transitions.
 * Audit rows are written inside the same transaction (PostgreSQL)
 * or appended atomically under the mutex (memory). Audit metadata
 * never contains email or token material.
 */
import { HttpStatus } from '@nestjs/common';
import type { OrganizationRole } from './identity.types';
import {
  InviteError,
  type InviteAuditRecord,
  type InviteRecord,
  type InviteStatus,
  type InvitableRole,
  type MailOutboxRecord,
  type MailOutboxStatus,
} from './invite.types';

export interface InviteWithMeta {
  invite: InviteRecord;
  grantThreadIds: string[];
  grantExpiresAt: Date | null;
  mailStatus: MailOutboxStatus | null;
  mailAttempts: number;
}

export interface CreateInviteInput {
  organizationId: string;
  email: string;
  role: InvitableRole;
  tokenHash: string;
  invitedByUserId: string;
  expiresAt: Date;
  grantThreadIds: string[];
  grantExpiresAt: Date | null;
  outboxPayloadCiphertext: string;
  now: Date;
}

export interface AcceptOutcome {
  invite: InviteRecord;
  userId: string;
  /** Resulting membership role (existing owner is never downgraded). */
  membershipRole: OrganizationRole;
  grantCount: number;
}

export interface InviteStore {
  readonly kind: 'memory' | 'postgres';
  /** Serialize check-then-act in memory mode; passthrough on PG. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  createInvite(input: CreateInviteInput): Promise<InviteWithMeta>;
  listInvites(
    organizationId: string,
    status: InviteStatus | null,
    now: Date,
  ): Promise<InviteWithMeta[]>;
  getInvite(
    organizationId: string,
    inviteId: string,
    now: Date,
  ): Promise<InviteWithMeta | null>;
  /**
   * Rotate a pending invite, or — decided atomically under the
   * same lock/transaction, never from a preliminary read — if
   * the invite is expired at mutation time, issue a NEW invite
   * (same email + role, no grants carried over).
   */
  resendInvite(input: {
    organizationId: string;
    inviteId: string;
    newTokenHash: string;
    expiresAt: Date;
    outboxPayloadCiphertext: string;
    actorUserId: string;
    now: Date;
  }): Promise<InviteWithMeta>;
  revokeInvite(input: {
    organizationId: string;
    inviteId: string;
    actorUserId: string;
    now: Date;
  }): Promise<InviteWithMeta>;
  /** Token lookup for preview/accept; lazily expires stale invites. */
  findByTokenHash(tokenHash: string, now: Date): Promise<InviteRecord | null>;
  acceptPassword(input: {
    tokenHash: string;
    expectedEmail: string | null;
    now: Date;
    /** Existing membership role lookup (memory owner guard). */
    existingRole: (
      organizationId: string,
    ) => Promise<OrganizationRole | null>;
    createUser: (
      handle: unknown,
      invite: InviteRecord,
    ) => Promise<{ userId: string; created: boolean }>;
  }): Promise<AcceptOutcome & { createdUser: boolean }>;
  createBinding(input: {
    tokenHash: string;
    secretHash: string;
    expiresAt: Date;
    now: Date;
  }): Promise<{ invite: InviteRecord; bindingId: string }>;
  acceptGoogle(input: {
    bindingSecretHash: string;
    sessionUserId: string;
    sessionEmail: string;
    existingRole: (
      organizationId: string,
    ) => Promise<OrganizationRole | null>;
    now: Date;
  }): Promise<AcceptOutcome>;
  /**
   * Enqueue password-reset mail (Slice 4): same outbox, kind
   * `password-reset`, no invite/tenant. A newer request supersedes
   * still-pending reset mail for the same recipient (payload wiped)
   * so only the freshest link is deliverable; a row already claimed
   * (`sending`) is left to finish. Returns the new row id.
   */
  enqueuePasswordResetMail(input: {
    recipientEmail: string;
    outboxPayloadCiphertext: string;
    now: Date;
  }): Promise<string>;
  /** Outbox counts by status/kind for health/dead-letter checks. */
  mailOutboxStats(): Promise<
    Array<{ kind: string; status: MailOutboxStatus; count: number }>
  >;
  /** Claim due mail (bounded attempts, crash-lease reclaim). */
  claimDueMail(now: Date, limit: number): Promise<MailOutboxRecord[]>;
  completeMail(input: {
    id: string;
    sent: boolean;
    errorCode: string | null;
    /** Null next attempt = terminal failure (payload wiped). */
    nextAttemptAt: Date | null;
    now: Date;
  }): Promise<void>;
  /** Memory-mode audit trail for tests; PG audits live in audit_logs. */
  auditLog(): InviteAuditRecord[];
}

export const alreadyPending = (existingInviteId: string): InviteError =>
  new InviteError(
    HttpStatus.CONFLICT,
    'invite_already_pending',
    'A pending invite already exists for this email',
    { existingInviteId },
  );

export const alreadyMember = (): InviteError =>
  new InviteError(
    HttpStatus.CONFLICT,
    'already_member',
    'This email is already a member of the organization',
  );

export const threadNotFound = (): InviteError =>
  new InviteError(HttpStatus.NOT_FOUND, 'thread_not_found', 'Not found');

export function inviteAudit(
  invite: InviteRecord,
  actor: string,
  action: string,
  metadata: Record<string, unknown> | null,
  now: Date,
): InviteAuditRecord {
  return {
    tenantId: invite.organizationId,
    actor,
    action,
    targetType: 'human_invite',
    targetId: invite.id,
    metadata,
    at: now.toISOString(),
  };
}
