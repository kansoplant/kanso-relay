/**
 * Slice 3 member/grant store contract. Implementations:
 * PgMemberAdminStore (one transaction per mutation, member rows
 * locked in user-id order, audit in the same transaction) and
 * MemoryMemberAdminStore (tests; serialized on the invite-store
 * mutex so grant activation and grant administration cannot race).
 * Authority is re-read inside the mutation: a preliminary service
 * check never decides a locked transition.
 */
import { createHash } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import type { OrganizationRole } from './identity.types';
import { InviteError } from './invite.types';
import type { ThreadPickerQuery } from './member-admin.dto';
import type {
  GrantRevokeResult,
  HumanGrantDto,
  MemberMutationResult,
  ThreadPickerPage,
  ThreadViewerDto,
} from './member-admin.types';

export interface SessionRevokeOperation {
  intentId: string;
  /** Sessions already recorded as revoked by earlier attempts. */
  revokedCount: number;
  /** True when an open operation from an earlier attempt is resumed. */
  resumed: boolean;
}

export interface MemberAdminActor {
  organizationId: string;
  userId: string;
  role: OrganizationRole;
}

export interface MemberAdminStore {
  readonly kind: 'memory' | 'postgres';
  listThreads(
    actor: MemberAdminActor, query: ThreadPickerQuery,
  ): Promise<ThreadPickerPage>;
  listMemberGrants(
    actor: MemberAdminActor, userId: string, now: Date,
  ): Promise<HumanGrantDto[]>;
  listThreadViewers(
    actor: MemberAdminActor, threadId: string, now: Date,
  ): Promise<ThreadViewerDto[]>;
  createGrant(input: {
    actor: MemberAdminActor;
    userId: string;
    threadId: string;
    reason: string;
    expiresAt: Date;
    now: Date;
  }): Promise<HumanGrantDto>;
  revokeGrant(input: {
    actor: MemberAdminActor;
    userId: string;
    grantId: string;
    reason: string;
    acknowledgeLastGrant: boolean;
    now: Date;
  }): Promise<GrantRevokeResult>;
  changeRole(input: {
    actor: MemberAdminActor;
    userId: string;
    role: Exclude<OrganizationRole, 'owner'>;
    reason: string | null;
    now: Date;
  }): Promise<MemberMutationResult>;
  setLocked(input: {
    actor: MemberAdminActor;
    userId: string;
    locked: boolean;
    reason: string | null;
    now: Date;
  }): Promise<MemberMutationResult>;
  /**
   * Pre-provider authority check for session revoke: actor active
   * owner/admin in the tenant, target a member of the same tenant
   * (cross-tenant is a non-disclosing 404), canManageMember, not
   * self. The service must call this BEFORE listing the target's
   * provider sessions, so a forbidden or cross-tenant target never
   * reaches the identity provider at all. This check alone never
   * authorizes the effect: beginSessionRevoke revalidates the
   * same authority inside the snapshot transaction, closing the
   * race where authority changes while sessions are listed.
   */
  validateSessionRevokeTarget(
    actor: MemberAdminActor, userId: string,
  ): Promise<void>;
  /**
   * Session revoke runs as a durable operation because the provider
   * effect cannot join the store transaction. Phase 1 (this call)
   * locks actor + target member rows (user-id order, as every other
   * mutation), revalidates actor active owner/admin +
   * canManageMember + not self, and creates the pending operation
   * (org + target; actor is the originator) with the intent audit
   * `identity.member_sessions_revoke_requested` in the same
   * transaction/mutex. The caller must not touch provider sessions
   * unless this resolves; if it throws, zero sessions are revoked.
   *
   * Retry reconcile: if an open (pending/failed) operation already
   * exists for org + target — an earlier attempt died on a provider
   * error or on the completion audit — begin reuses it (same
   * intentId, no second intent audit, attempt counted; a resume
   * by a different manager is audited as such) and returns
   * the revoked count recorded so far, so the caller revokes only
   * the sessions that remain and completes the same operation.
   * Authority is revalidated on reuse exactly as on creation, so
   * any currently-authorized manager can reconcile an operation
   * stranded by an originator who lost authority — it is scoped
   * to org + target, never to the originating actor.
   */
  beginSessionRevoke(input: {
    actor: MemberAdminActor;
    userId: string;
    reason: string | null;
    /** Session ids present before any revoke; stored hashed and
     * unioned on resume, so the completion count is derivable
     * from durable state even if every progress/fail write after
     * a provider revoke is lost to an outage. */
    sessionIds: string[];
    now: Date;
  }): Promise<SessionRevokeOperation>;
  /**
   * Record sessions the provider has just revoked (`revokedCount`
   * is the additional count from this attempt) onto the open
   * operation, before completion is attempted. This is what makes
   * a later completion-audit failure reconcilable: the retry sees
   * zero remaining sessions but the recorded count survives.
   * No-op (returns the recorded total) once completed.
   */
  recordSessionRevokeProgress(input: {
    actor: MemberAdminActor;
    userId: string;
    intentId: string;
    revokedCount: number;
    now: Date;
  }): Promise<{ revokedCount: number }>;
  /**
   * Mark the open operation failed after a provider error, keeping
   * the recorded count (plus any `revokedCount` revoked in this
   * attempt but not yet recorded) and the attempt error, with a
   * `identity.member_sessions_revoke_failed` audit. The operation
   * stays open: the next begin for org + target resumes it. No-op
   * once completed.
   */
  failSessionRevoke(input: {
    actor: MemberAdminActor;
    userId: string;
    intentId: string;
    revokedCount: number;
    error: string;
    now: Date;
  }): Promise<void>;
  /**
   * Phase 2: mark the operation completed and write the completion
   * audit `identity.member_sessions_revoked` (intent id + total
   * revoked count) in the same transaction. Idempotent: completing an already-completed
   * operation writes no second audit and returns the recorded
   * total. No authority re-check: authorization was settled (and
   * audited) at intent time, so a role/lock change racing the
   * provider call cannot strand a performed revoke without its
   * completion record.
   */
  completeSessionRevoke(input: {
    actor: MemberAdminActor;
    userId: string;
    intentId: string;
    /** Session ids still present after the revoke loop. The
     * recorded total is max(progress-recorded count, durable
     * snapshot ids no longer present), so a progress-write outage
     * cannot lose the audit count. */
    remainingSessionIds: string[];
    reason: string | null;
    now: Date;
  }): Promise<{ revokedCount: number }>;
  auditLog(): Array<{
    tenantId: string; actor: string; action: string;
    targetType: string; targetId: string;
    metadata: Record<string, unknown> | null; at: string;
  }>;
}

export const memberNotFound = (): InviteError =>
  new InviteError(HttpStatus.NOT_FOUND, 'member_not_found', 'Not found');
export const grantNotFound = (): InviteError =>
  new InviteError(HttpStatus.NOT_FOUND, 'grant_not_found', 'Not found');
export const grantForbidden = (): InviteError =>
  new InviteError(HttpStatus.FORBIDDEN, 'grant_forbidden',
    'Only the Owner may administer view grants until ADR-0023 is approved');
export const memberForbidden = (message = 'Your role may not manage this member'): InviteError =>
  new InviteError(HttpStatus.FORBIDDEN, 'member_forbidden', message);
export const sessionSelfForbidden = (): InviteError =>
  memberForbidden('Use your own session settings for your sessions');

/** Admin manages participant/monitor only; Owner manages everyone. */
export function canManageMember(
  actorRole: OrganizationRole, targetRole: OrganizationRole,
): boolean {
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') {
    return targetRole === 'participant' || targetRole === 'monitor';
  }
  return false;
}

/** Session ids are credential-adjacent: only hashes are stored. */
export const hashSessionIds = (ids: string[]): string[] =>
  [...new Set(ids.map((id) =>
    createHash('sha256').update(id).digest('hex')))];

/** Durable completion total from snapshot vs still-present ids. */
export function sessionRevokeTotal(
  recordedCount: number, snapshotHashes: string[],
  remainingSessionIds: string[],
): number {
  const remaining = new Set(hashSessionIds(remainingSessionIds));
  const gone = snapshotHashes.filter((h) => !remaining.has(h)).length;
  return Math.max(recordedCount, gone);
}
