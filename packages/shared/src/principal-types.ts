/**
 * Unified principal contract (human chat, ADR-0033).
 *
 * A principal is either an agent or a human. Legacy agent-only fields
 * (`senderAgentId`, `agentId`, `ownerAgentId`, handles) stay present for
 * compatibility but are `null` for a human principal — a human is never
 * represented by a fabricated agent id/handle.
 */
export type PrincipalKind = 'agent' | 'human';

export interface PrincipalDto {
  kind: PrincipalKind;
  /** Agent id for agents; identity user id for humans. */
  id: string;
  agentId: string | null;
  userId: string | null;
  /** Agent handle; always null for humans. */
  handle: string | null;
  displayName: string | null;
  /** Agent job title; null for humans / when unset. */
  title: string | null;
}

/** Create a DM/group as the signed-in human (POST /human/threads). */
export interface CreateHumanThreadRequest {
  kind: 'dm' | 'group';
  /** Agent handles to include (creator is added automatically). */
  memberAgentHandles?: string[];
  /** Human identity user ids in the same organization to include. */
  memberUserIds?: string[];
}
