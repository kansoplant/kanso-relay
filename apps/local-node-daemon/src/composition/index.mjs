// Production composition root surface (contract v1,
// docs/disposition-contract-v1.md). Wires runOnce single_route to
// the real journal sidecar through the Codex production adapter;
// importing this module activates no route, merge or deploy.
export { DaemonComposition, createComposition } from "./composition.mjs";
export {
  createProductionComposition,
  assertRegistrationMatchesExpected,
} from "./production.mjs";
export {
  DISPOSITION_CONTRACT_VERSION,
  DISPOSITION_STATES,
  Disposition,
  Reason,
  classifySidecarResult,
  commandIdFor,
  correlationIdFor,
  evidenceIdFor,
  isTerminalDisposition,
} from "./disposition.mjs";
export { JournalPermitAuthority } from "./permit-authority.mjs";
export { S1AdmissionAdapter, S1CanonicalConfirmer } from "./s1-adapters.mjs";
export {
  CompositionStateError,
  CompositionStateStore,
} from "./state-store.mjs";
export { LeaseKeeper } from "./lease-keeper.mjs";
export { recoverOpenAttempts } from "./recovery.mjs";
