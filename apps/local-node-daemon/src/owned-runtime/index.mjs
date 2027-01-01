// Owned-runtime production surface (plan v0.5 §7): staged
// wiring, protected-path guard, delivery transport over the
// retained connection, and the real adapters. Importing
// activates nothing; defaults fail closed until qualified.
export { createPathGuard, pathGuardFromDeps } from "./path-guard.mjs";
export { validateOwnedRuntimeConfig, requestedFromOwnedConfig }
  from "./config.mjs";
export {
  createBoundedGrantRegistrar, createPoolLeaseClient,
  createLifecycleJournal, createHumanDecisionAdapter,
  createDefaultRolloutReader, createJournalInitializer,
} from "./adapters.mjs";
export { ProviderConnection, createProviderConnectionFactory }
  from "./provider-connection.mjs";
export { OwnedDeliveryTransport } from "./delivery-transport.mjs";
export { OwnedPoolAuthority } from "./pool-authority.mjs";
export { createOwnedRuntime } from "./wiring.mjs";
export { runOwnedCommand } from "./command.mjs";
