/**
 * M9 Slice 3 member/grant administration types.
 *
 * Authority (Owner chốt 2026-12-19 + Codex plan review):
 * - Grant administration is Owner-only until ADR-0023 is approved;
 *   no self-grant; every manual grant carries reason + expiry.
 *   An explicit grant TO another Owner is allowed (required for
 *   human threads; redundant for agent-agent, but audited and
 *   expiring like any other grant).
 * - A monitor must hold at least one active view grant: monitor
 *   invites require >=1 pre-assigned thread, changing a member to
 *   monitor requires an existing active grant, and revoking a
 *   monitor's last grant needs explicit acknowledgement.
 * - Membership (role/status) and view grants are separate records;
 *   a grant never makes its holder a thread member/sender.
 */
import type { MembershipStatus, OrganizationRole } from './identity.types';

export interface ThreadPickerItem {
  id: string;
  kind: 'dm' | 'group';
  title: string;
  memberCount: number;
  members: Array<{ agentId: string; handle: string; displayName: string | null }>;
  updatedAt: string;
}

export interface ThreadPickerPage {
  threads: ThreadPickerItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface HumanGrantDto {
  id: string;
  userId: string;
  threadId: string;
  threadTitle: string | null;
  threadKind: 'dm' | 'group' | null;
  grantedByUserId: string | null;
  reason: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  /** True while not revoked and not past expiry at read time. */
  active: boolean;
}

export interface ThreadViewerDto extends HumanGrantDto {
  email: string | null;
  displayName: string | null;
  role: OrganizationRole | null;
}

export interface MemberAdminCapabilities {
  role: OrganizationRole;
  organizationId: string;
  canManageMembers: boolean;
  canInviteAdmin: boolean;
  /** Pre-assigned invite grants + manual grant admin (Owner-only). */
  canManageGrants: boolean;
  /** ADR-0023 delegated Admin grant scope; always false until approved. */
  delegatedGrantAdmin: boolean;
}

export interface MemberMutationResult {
  userId: string;
  role: OrganizationRole;
  status: MembershipStatus;
  /** Grants cascade-revoked by the mutation (lock). */
  revokedGrantCount: number;
}

export interface GrantRevokeResult {
  grant: HumanGrantDto;
  /** Monitor now holds zero active grants (UI must warn). */
  lastGrantRevoked: boolean;
}
