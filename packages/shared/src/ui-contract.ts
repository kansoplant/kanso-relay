/**
 * M8.5 Slice 0 — UI/API contract types.
 * Normative companion: docs/design/m85-slice0-contract.md.
 * Types only; no runtime behaviour, no permission widening.
 */

export type RelayRole = 'owner' | 'admin' | 'participant' | 'viewer';

export type ConversationFilter = 'all' | 'personal' | 'direct' | 'group';

export type PresenceStatus = 'active' | 'processing' | 'offline' | 'unknown';

/** Relay transport/lifecycle events only — never work-status inference. */
export type ActivityEventType =
  | 'message.queued'
  | 'message.claimed'
  | 'message.acked'
  | 'message.dead_letter'
  | 'asset.uploaded'
  | 'asset.attached'
  | 'asset.downloaded'
  | 'grant.issued'
  | 'grant.revoked'
  | 'grant.expired'
  | 'viewer.opened'
  | 'thread.member_added'
  | 'thread.member_removed'
  | 'token.issued'
  | 'token.revoked';

export interface ActivityEvent {
  eventType: ActivityEventType;
  actorId: string;
  actorName: string;
  threadId?: string;
  objectId?: string;
  occurredAt: string;
}

export interface ConversationListItem {
  threadId: string;
  kind: 'direct' | 'group';
  title: string;
  /** Member ids for stacked group avatar + count badge. */
  avatarMemberIds: string[];
  memberCount: number;
  /** Content: present only for participants / active grant viewers. */
  lastMessagePreview?: string;
  lastMessageAt?: string;
  unreadCount?: number;
}

export interface Presence {
  status: PresenceStatus;
  observedAt: string;
  expiresAt: string;
}

export interface DirectoryEntry {
  id: string;
  kind: 'human' | 'agent' | 'department';
  displayName: string;
  role?: string;
  departmentCode?: string;
  status: 'active' | 'inactive' | 'unknown';
}
