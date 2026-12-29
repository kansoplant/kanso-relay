// Public surface of the Codex B wrapper slice: contract, pure
// validation/mapping helpers, the observation-only wrapper, the
// sidecar permit authority port (with its in-memory reference
// implementation) and test mocks. No upstream code is linked or
// executed from here, and nothing here claims, admits, settles or
// ACKs — that lifecycle belongs to the sidecar consuming these
// observations. Permit issuance is the sidecar's; the wrapper only
// inspects/consumes permits through the injected authority.
export {
  UPSTREAM_PIN,
  SEAM_ALLOWLIST,
  SEAM_DENYLIST,
  Hide,
  Outcome,
  Code,
  SeamError,
  assertSeamSurface,
  isSha256Digest,
} from "./contract.mjs";
export {
  isValidHomeBareName,
  validateRegistration,
  validateDelivery,
  policyMatches,
} from "./binding.mjs";
export {
  CREDENTIAL_OVERRIDES,
  buildCleanEnv,
  checkExistingProcessEnv,
} from "./clean-env.mjs";
export { mapOutcome, classifyCompletion } from "./outcome.mjs";
export {
  SidecarPermitAuthority,
  assertPermitAuthoritySurface,
  bindingFingerprint,
  permitBinding,
} from "./permit-authority.mjs";
export {
  verifyRolloutSnapshot,
  rolloutSnapshotView,
  verifyReceipt,
  buildEvidence,
  reconcileEvidence,
} from "./receipt.mjs";
export {
  snapshotDelivery,
  snapshotObserveInput,
  snapshotRegistration,
  snapshotSubmitInput,
} from "./snapshot.mjs";
export { CodexBWrapper } from "./wrapper.mjs";
export {
  MockCodexSeam,
  makeRegistration,
  makeDelivery,
  makeRolloutSnapshot,
  makeReceipt,
  sha256Digest,
} from "./mock-seam.mjs";
