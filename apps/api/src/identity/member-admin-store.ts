/**
 * Slice 3 member/grant store contract. Implementations:
 * PgMemberAdminStore (one transaction per mutation, member rows
 * locked in user-id order, audit in the same transaction) and
 * MemoryMemberAdminStore (tests; serialized on the invite-store
 * mutex so grant activation and grant administration cannot race).
 * Authority is re-read inside the mutation: a preliminary service
 * check never decides a locked transition.
 */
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
   * Session revoke is two-phase because the provider effect cannot
   * join the store transaction. Phase 1 (this call) locks actor +
   * target member rows (user-id order, as every other mutation),
   * revalidates actor active owner/admin + canManageMember + not
   * self, and writes the intent audit
   * `identity.member_sessions_revoke_requested` in the same
   * transaction/mutex. The caller must not touch provider sessions
   * unless this resolves; if it throws, zero sessions are revoked.
   */
  beginSessionRevoke(input: {
    actor: MemberAdminActor;
    userId: string;
    reason: string | null;
    now: Date;
  }): Promise<{ intentId: string }>;
  /**
   * Phase 2: completion audit `identity.member_sessions_revoked`
   * carrying the phase-1 intent id + revoked count. No authority
   * re-check: authorization was settled (and audited) at intent
   * time, so a role/lock change racing the provider call cannot
   * strand a performed revoke without its completion record.
   */
  completeSessionRevoke(input: {
    actor: MemberAdminActor;
    userId: string;
    intentId: string;
    revokedCount: number;
    reason: string | null;
    now: Date;
  }): Promise<void>;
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
