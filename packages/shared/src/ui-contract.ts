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
  | 'message.quarantined'
  | 'message.rejected'
  | 'asset.uploaded'
  | 'asset.attached'
  | 'asset.downloaded'
  | 'grant.issued'
  | 'grant.revoked'
  | 'grant.expired'
  | 'viewer.opened'
  | 'thread.created'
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

export interface ActivityPage {
  data: ActivityEvent[]; total: number; limit: number; offset: number;
}

export type NotificationCategory = 'messages' | 'monitor' | 'system';
export type NotificationFilter = 'all' | 'unread' | 'monitor' | 'system';
/** In-app notification derived from a recorded Relay event only. No content/preview. */
export interface RelayNotification extends ActivityEvent {
  id: string;
  category: NotificationCategory;
  readAt: string | null;
}
export interface NotificationPage {
  data: RelayNotification[]; total: number; unreadCount: number; limit: number; offset: number;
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
export interface PresenceEntry { agentId: string; handle: string; displayName: string; presence: Presence }

/** M8.5 Profile: identity-independent preferences only; security is M9. */
export interface ProfilePreferences {
  theme: 'system' | 'light' | 'dark';
  density: 'comfortable' | 'compact';
  language: 'vi' | 'en';
  notificationsEnabled: boolean;
  updatedAt: string | null;
}

/** Metadata search only: never message text/preview/snippet. */
export interface SearchResult {
  kind: 'directory' | 'thread' | 'document';
  id: string;
  title: string;
  subtitle: string;
  threadId?: string;
  /** Screen that opens threadId: participant threads in Messages,
   *  Monitor-grant threads in Monitor. Absent for directory results. */
  mode?: 'messages' | 'monitor';
  updatedAt?: string;
}
export interface SearchPage { data: SearchResult[]; total: number; limit: number }

/** The 9 Agent Standard departments (D-05); seeded idempotently by code. */
export type DepartmentCode =
  | 'executive-management'
  | 'marketing-creative'
  | 'technology-automation'
  | 'finance-accounting'
  | 'sales-customer-service'
  | 'operations-supply-chain'
  | 'research-business-intelligence'
  | 'hr-administration'
  | 'infrastructure-data-management';

/**
 * Three separate department states, never conflated:
 * structure approved (Agent Standard) ≠ department activated ≠
 * a person/agent appointed to a position in it. Membership alone
 * grants no chat, Monitor, or admin rights.
 */
export type DepartmentStructureState = 'approved' | 'not_approved';
export type DepartmentActivationState = 'activated' | 'not_activated';
export type DepartmentMembershipState = 'member' | 'former_member' | 'not_member';
export type DepartmentAppointmentState = 'appointed' | 'not_appointed';

export interface DirectoryAvatar {
  /** Real image when available; UI falls back to initials on a token tone. */
  url?: string;
  initials: string;
  tone?: 'sage' | 'blue' | 'sand' | 'lavender' | 'neutral';
}

export interface DirectoryDepartmentLink {
  code: DepartmentCode;
  membershipState: DepartmentMembershipState;
  appointmentState: DepartmentAppointmentState;
}

interface DirectoryEntryBase {
  id: string;
  displayName: string;
  avatar: DirectoryAvatar;
  description?: string;
  status: 'active' | 'inactive' | 'unknown';
}

export interface PersonDirectoryEntry extends DirectoryEntryBase {
  kind: 'human' | 'agent';
  handle?: string;
  /** Agent job title (`agents.title`); null/absent when unset. */
  title?: string | null;
  role?: string;
  department?: DirectoryDepartmentLink;
  presence?: Presence;
}

export interface DepartmentDirectoryEntry extends DirectoryEntryBase {
  kind: 'department';
  code: DepartmentCode;
  structureState: DepartmentStructureState;
  activationState: DepartmentActivationState;
  memberCount: number;
  /** Representative members for the stacked department avatar. */
  avatarMemberIds: string[];
}

export type DirectoryEntry = PersonDirectoryEntry | DepartmentDirectoryEntry;
