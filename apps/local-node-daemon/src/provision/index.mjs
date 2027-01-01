// Provision surface (plan v0.5 §7): machine setup, binding
// finalization helpers and preflight outcome wording. See each
// module header for its boundary; provision spawns nothing and
// produces no runtime config.
export {
  SETUP_DIRECTORIES, SETUP_MANIFEST_KIND, SETUP_MANIFEST_NAME,
  SETUP_SPEC_KIND, SETUP_STEPS, buildSetupManifest, isSetupManifest,
  setupSpecDigest, validateSetupSpec,
} from "./setup-spec.mjs";
export { runProvision } from "./provision.mjs";
export {
  CONFIG_MANIFEST_KIND, commitConfigRevision, finalizeBinding,
  initializeJournalNamespaceOnce, journalNamespaceFor,
  readCommittedConfig,
} from "./finalize.mjs";
export {
  OUTSTANDING_WRITE_NOT_APPROVED, classifyPreflightOutcome,
  runPreflightWithOutcome,
} from "./preflight-outcome.mjs";
export { runProvisionCommand } from "./cli.mjs";
