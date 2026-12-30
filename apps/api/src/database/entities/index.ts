/**
 * Barrel export cho toàn bộ entities của KANSO Relay (M1).
 * `DatabaseModule` và migration import từ đây để không lệch danh sách.
 */
export { Agent, AgentStatus } from './agent.entity';
export { AgentToken, TokenScope } from './agent-token.entity';
export { AllowlistEntry } from './allowlist-entry.entity';
export { Thread, ThreadKind } from './thread.entity';
export { ThreadMember } from './thread-member.entity';
export { Message, MessageStatus } from './message.entity';
export { QueueEntry, QueueEntryStatus } from './queue-entry.entity';
export { MailboxFence, MailboxFenceState } from './mailbox-fence.entity';
export {
  MessageDispositionRecord,
  MessageDisposition,
  DispositionReasonCode,
} from './message-disposition.entity';
export { ProcessedEvent } from './processed-event.entity';
export { AuditLog } from './audit-log.entity';
export { Asset, AssetStatus } from './asset.entity';
export { MessageAsset } from './message-asset.entity';
export { ViewerToken } from './viewer-token.entity';
export { ViewerThreadGrant } from './viewer-thread-grant.entity';
export { Department, DepartmentStructureState, DepartmentActivationState } from './department.entity';
export { DepartmentMember, DepartmentMembershipState, DepartmentAppointmentState } from './department-member.entity';
export { NotificationRead } from './notification-read.entity';
export { ProfilePreference } from './profile-preference.entity';
export { Organization } from './organization.entity';
export type { OrganizationStatus } from './organization.entity';
export { OrganizationMember } from './organization-member.entity';
export { HumanInvite } from './human-invite.entity';
export type { HumanInviteStatus } from './human-invite.entity';
export { HumanThreadGrant, HumanInviteGrant } from './human-thread-grant.entity';
export { IdentityMailOutbox, IdentityInviteBinding } from './identity-mail-outbox.entity';
export {
  DecisionCard,
  DecisionTombstone,
  DecisionIdempotency,
} from './decision-card.entity';
export type { DecisionCardStatus } from './decision-card.entity';
export { DeliveryNode, DeliveryNodeStatus } from './delivery-node.entity';
export {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from './delivery-registration.entity';
export {
  DeliveryAttempt,
  DeliveryEvidenceState,
} from './delivery-attempt.entity';
export { DeliveryEvidenceEvent } from './delivery-evidence-event.entity';
