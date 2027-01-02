// Owned-runtime production surface (plan v0.5 §7): staged
// wiring, account groups/reservation, protected-path
// guard, delivery transport, and the real adapters. Importing
// activates nothing; defaults fail closed until qualified.
export { createPathGuard, pathGuardFromDeps } from "./path-guard.mjs";
export { validateOwnedRuntimeConfig, requestedFromOwnedConfig }
  from "./config.mjs";
export {
  createBoundedGrantRegistrar,
  createLifecycleJournal, createHumanDecisionAdapter,
  createDefaultRolloutReader, createJournalInitializer,
} from "./adapters.mjs";
export {
  validateAccountGroups, selectAccount, quotaSnapshotBlocker,
  groupForBinding, canonicalPathKey,
} from "./account-groups.mjs";
export { AccountGroupRegistry }
  from "./account-group-registry.mjs";
export { AccountGroupAuthority }
  from "./account-group-authority.mjs";
export { createReservationClient }
  from "./reservation-client.mjs";
export {
  createQuotaTracker, refreshQuotaSnapshot, refreshGroupQuota,
} from "./quota-observation.mjs";
export { ProviderConnection, createProviderConnectionFactory }
  from "./provider-connection.mjs";
export { OwnedDeliveryTransport } from "./delivery-transport.mjs";
export { createDefaultQuotaProbe }
  from "./default-quota-probe.mjs";
export {
  probeAccountQuota, parseRateLimitsRead, quotaGate,
  quotaFrameGate, createAppServerProbeConnection,
} from "./quota-probe.mjs";
export { createAccountCli } from "./account-cli.mjs";
export { createAccountCliStore } from "./account-cli-store.mjs";
export { runAccountCommand } from "./account-command.mjs";
export { createOwnedRuntime } from "./wiring.mjs";
export { runOwnedCommand } from "./command.mjs";
