// Daemon supervisor core surface (plan v0.5 §2/§4/§5/§6).
// Provision/status/CLI teams consume this index only: launch,
// retire, deliver, status, approval decide via supervisor.broker,
// registry snapshot/isClaimable. Importing activates nothing;
// the default child adapter fails closed until the native
// Windows suspended-create adapter is wired and qualified.
export { RuntimeError, RuntimeCode } from "./errors.mjs";
export {
  LifecycleState, LIFECYCLE_TRANSITIONS, canTransition,
  isTerminalState, isClaimableState, validateRequested,
  createLaunchRecord, transitionRecord,
} from "./lifecycle.mjs";
export {
  OWNED_LAUNCH_ACK_TYPE, OWNED_LAUNCH_ACK_VERSION,
  RUNTIME_SCHEMA_VERSION, providerThreadRefHash,
  buildOwnedLaunchAck, validateOwnedLaunchAck,
} from "./proof.mjs";
export { RuntimeRegistry } from "./registry.mjs";
export { LeaseOwnership } from "./lease.mjs";
export {
  buildSpawnSpec, assertChildAdapter, assertSuspendedInJob,
  createDefaultChildAdapter,
} from "./child-adapter.mjs";
export {
  ApprovalBroker, APPROVAL_METHODS, APPROVAL_TTL_MS,
} from "./approval-broker.mjs";
export {
  SerialDeliveryQueue, DeliveryOutcome, classifyDeliveryOutcome,
  issueDeliveryGrant, DELIVERY_GRANT_MAX_MS,
} from "./delivery.mjs";
export { RuntimeSupervisor } from "./supervisor.mjs";
export { buildStatusView } from "./status-view.mjs";
