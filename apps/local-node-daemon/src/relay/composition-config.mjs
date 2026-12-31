// Versioned composition boundary inside config schema v1 (AC-03):
// the explicit operator declaration that lets the entrypoint compose
// the single_route handler — journal/state/anchor/registration paths,
// the exact expected Codex binding, local wrapper config, and the
// Pool/native/durability dependency kinds. Unknown fields are
// rejected at every level; no secret value ever lives here (tokens
// stay env-var names in the relay config, the registration file is
// parsed by the journal package and rejects unknown fields itself).
//
// Dependency kinds are declarations, not switches: `pool.kind` must
// be "external" (the in-memory reference Pool is never an authority
// and cannot be selected here). `native.kind` is "unavailable"
// unless a versioned `launcher` object (src/launcher/) pins the
// qualified helper by path + SHA-256, in which case it may be
// "helper" and the single production builder wires it — the hash
// pin, not the kind string, is what turns the binary on, and any
// drift refuses pre-claim.
import { validateLauncherConfig } from "../launcher/config-schema.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOME_BARE_NAME = /^\.codex(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?$/;

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const invalid = () => fail("relay_config_composition_invalid");
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

function exactKeys(raw, allowed) {
  if (!isPlain(raw)) invalid();
  for (const k of Object.keys(raw)) if (!allowed.has(k)) {
    fail("relay_config_unknown_field");
  }
}

function pathField(raw, field) {
  if (!isNonEmptyString(raw[field])) invalid();
  return raw[field];
}

function validatePolicy(raw) {
  exactKeys(raw, new Set([
    "sandbox", "approval", "networkAccess", "mcpServers", "hookTrust",
  ]));
  if (!isNonEmptyString(raw.sandbox) || !isNonEmptyString(raw.approval)) {
    invalid();
  }
  if (typeof raw.networkAccess !== "boolean") invalid();
  if (!Array.isArray(raw.mcpServers) ||
      !raw.mcpServers.every(isNonEmptyString)) invalid();
  if (raw.hookTrust !== undefined && !isNonEmptyString(raw.hookTrust)) {
    invalid();
  }
  return Object.freeze({
    sandbox: raw.sandbox,
    approval: raw.approval,
    networkAccess: raw.networkAccess,
    mcpServers: Object.freeze([...raw.mcpServers]),
    ...(raw.hookTrust !== undefined ? { hookTrust: raw.hookTrust } : {}),
  });
}

function policyEqual(a, b) {
  return a.sandbox === b.sandbox && a.approval === b.approval &&
    a.networkAccess === b.networkAccess &&
    (a.hookTrust ?? null) === (b.hookTrust ?? null) &&
    a.mcpServers.length === b.mcpServers.length &&
    a.mcpServers.every((v, i) => v === b.mcpServers[i]);
}

function validateLocalConfig(raw) {
  exactKeys(raw, new Set([
    "homeBareName", "homeRealPath", "workspaceCwd", "model",
    "allowedModels", "policy",
  ]));
  if (!HOME_BARE_NAME.test(raw.homeBareName ?? "")) invalid();
  for (const f of ["homeRealPath", "workspaceCwd", "model"]) {
    if (!isNonEmptyString(raw[f])) invalid();
  }
  if (!Array.isArray(raw.allowedModels) || raw.allowedModels.length === 0 ||
      !raw.allowedModels.every(isNonEmptyString) ||
      !raw.allowedModels.includes(raw.model)) invalid();
  return Object.freeze({
    homeBareName: raw.homeBareName,
    homeRealPath: raw.homeRealPath,
    workspaceCwd: raw.workspaceCwd,
    model: raw.model,
    allowedModels: Object.freeze([...raw.allowedModels]),
    policy: validatePolicy(raw.policy),
  });
}

function validateExpectedBinding(raw) {
  exactKeys(raw, new Set([
    "registrationId", "recipientId", "generation", "homeIdentity",
    "homeBareName", "threadId", "workspaceCwd", "model", "policy",
  ]));
  if (!UUID.test(raw.registrationId ?? "") ||
      !UUID.test(raw.recipientId ?? "")) invalid();
  if (!Number.isInteger(raw.generation) || raw.generation < 1) invalid();
  if (!HOME_BARE_NAME.test(raw.homeBareName ?? "")) invalid();
  for (const f of ["homeIdentity", "threadId", "workspaceCwd", "model"]) {
    if (!isNonEmptyString(raw[f])) invalid();
  }
  return Object.freeze({
    registrationId: raw.registrationId,
    recipientId: raw.recipientId,
    generation: raw.generation,
    homeIdentity: raw.homeIdentity,
    homeBareName: raw.homeBareName,
    threadId: raw.threadId,
    workspaceCwd: raw.workspaceCwd,
    model: raw.model,
    policy: validatePolicy(raw.policy),
  });
}

function validateKind(raw, field, only) {
  if (raw === undefined) return Object.freeze({ kind: only });
  exactKeys(raw, new Set(["kind"]));
  // Any other kind — including an in-memory/reference Pool or a
  // claimed native binary — is not selectable from config.
  if (raw[field] !== only) invalid();
  return Object.freeze({ kind: only });
}

function validateNativeKind(raw, hasLauncher) {
  if (raw === undefined) return Object.freeze({ kind: "unavailable" });
  exactKeys(raw, new Set(["kind"]));
  if (raw.kind === "unavailable") return Object.freeze({ kind: "unavailable" });
  // "helper" is only meaningful with the launcher pin beside it;
  // a bare claim of a linked binary stays unselectable.
  if (raw.kind === "helper" && hasLauncher) {
    return Object.freeze({ kind: "helper" });
  }
  invalid();
}

function validateDurability(raw) {
  if (raw === undefined) return null;
  exactKeys(raw, new Set(["aclOwnerSid", "aclAllowSystem"]));
  if (raw.aclOwnerSid !== undefined &&
      !isNonEmptyString(raw.aclOwnerSid)) invalid();
  if (raw.aclAllowSystem !== undefined &&
      typeof raw.aclAllowSystem !== "boolean") invalid();
  return Object.freeze({
    aclOwnerSid: raw.aclOwnerSid ?? null,
    aclAllowSystem: raw.aclAllowSystem === true,
  });
}

/**
 * Validate the optional `composition` object. `relay` carries the
 * already-validated relay identity for cross-checks: the expected
 * binding must name exactly this recipient (and registration, when
 * the relay config pins one), and local config must agree with the
 * expected binding field-for-field, so composition can never drift
 * from the operator-pinned binding by construction.
 */
export function validateCompositionConfig(raw, relay) {
  if (raw === undefined) return null;
  exactKeys(raw, new Set([
    "version", "journalDir", "continuityAnchorPath", "stateStorePath",
    "registrationPath", "nodeId", "providerSessionRef",
    "expectedSessionGeneration", "provisionNewJournal", "localConfig",
    "expectedBinding", "pool", "native", "durability", "launcher",
  ]));
  if (raw.version !== 1) fail("relay_config_composition_version_unsupported");
  if (!UUID.test(raw.nodeId ?? "")) invalid();
  if (!isNonEmptyString(raw.providerSessionRef)) invalid();
  if (!Number.isInteger(raw.expectedSessionGeneration) ||
      raw.expectedSessionGeneration < 1) invalid();
  if (raw.provisionNewJournal !== undefined &&
      typeof raw.provisionNewJournal !== "boolean") invalid();
  const localConfig = validateLocalConfig(raw.localConfig);
  const expectedBinding = validateExpectedBinding(raw.expectedBinding);
  if (expectedBinding.recipientId !== relay.recipientAgentId) invalid();
  if (relay.registrationId &&
      expectedBinding.registrationId !== relay.registrationId) invalid();
  if (localConfig.homeBareName !== expectedBinding.homeBareName ||
      localConfig.workspaceCwd !== expectedBinding.workspaceCwd ||
      localConfig.model !== expectedBinding.model ||
      !policyEqual(localConfig.policy, expectedBinding.policy)) invalid();
  const launcher = validateLauncherConfig(raw.launcher);
  return Object.freeze({
    version: 1,
    journalDir: pathField(raw, "journalDir"),
    continuityAnchorPath: pathField(raw, "continuityAnchorPath"),
    stateStorePath: pathField(raw, "stateStorePath"),
    registrationPath: pathField(raw, "registrationPath"),
    nodeId: raw.nodeId,
    providerSessionRef: raw.providerSessionRef,
    expectedSessionGeneration: raw.expectedSessionGeneration,
    // Provisioning is an explicit operator act, never a default:
    // a missing journal/anchor otherwise fails closed at open.
    provisionNewJournal: raw.provisionNewJournal === true,
    localConfig,
    expectedBinding,
    pool: validateKind(raw.pool, "kind", "external"),
    native: validateNativeKind(raw.native, launcher !== null),
    durability: validateDurability(raw.durability),
    launcher,
  });
}
