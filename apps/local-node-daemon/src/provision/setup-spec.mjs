// Provision setup spec + setup manifest shapes (plan v0.5 §7).
//
// `provision` is machine setup only: it creates the protected
// state root/directories, pins the helper by digest and records
// credential *references*. It spawns nothing, produces no runtime
// config and cannot create the journal/anchor — journal genesis
// binds the real registrationId, which does not exist before
// registration (binding finalization, finalize.mjs, owns that).
//
// The setup manifest is explicitly non-runtime
// (`runtime: false`): nothing may claim, submit or ACK from it.
// Secrets have no field to live in: credential entries are the
// launcher's reference shapes ({kind:"env",name} or
// {kind:"dpapi-file",path}) and the manifest records only the
// reference kind, the env-var name, presence facts and hashes —
// never a plaintext value and never a DPAPI file's contents.
import { validateCredentialRef } from "../launcher/config-schema.mjs";
import { hashOfJson } from "../launcher/evidence.mjs";

export const SETUP_SPEC_KIND = "local_node_daemon_setup_spec";
export const SETUP_MANIFEST_KIND = "local_node_daemon_setup_manifest";
export const SETUP_MANIFEST_NAME = "setup-manifest.json";
// Fixed layout under the state root. `bindings/` holds one
// journal namespace per registration (created at finalization,
// never by provision); `config/` holds manifest-pointer config
// revisions (finalization); `credentials/` is where DPAPI
// reference files are expected to live on Windows.
export const SETUP_DIRECTORIES = Object.freeze([
  "bindings", "config", "config/revisions", "credentials",
]);
export const SETUP_STEPS = Object.freeze([
  "state_root", "directories", "helper_pin", "credential_references",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const SID = /^S-1-\d+(-\d+)+$/;
const PLACEHOLDER = /(^|[^A-Za-z0-9])REPLACE_[A-Z0-9_]+/;
const SPEC_KEYS = ["schemaVersion", "kind", "stateRoot", "recipientAgentId",
  "helper", "credentials", "aclOwnerSid"];
const HELPER_KEYS = ["path", "sha256", "qualified",
  "namespaceQualified", "codexHome"];
const CREDENTIAL_KEYS = ["agentTokenRef", "nodeTokenRef", "poolCredentialRef"];

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function rejectPlaceholders(value) {
  if (typeof value === "string") {
    if (PLACEHOLDER.test(value)) fail("config_placeholder_rejected");
    return;
  }
  if (Array.isArray(value)) { value.forEach(rejectPlaceholders); return; }
  if (isPlain(value)) Object.values(value).forEach(rejectPlaceholders);
}

function exactKeys(raw, allowed) {
  if (!isPlain(raw)) fail("setup_spec_invalid");
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) fail("setup_spec_unsupported");
  }
}

function absolutePath(value) {
  if (typeof value !== "string" || !ABSOLUTE_PATH.test(value)) {
    fail("setup_spec_invalid");
  }
  return value;
}

/**
 * Validate a provision setup spec. Returns the frozen spec.
 * Throws coded TypeErrors: setup_spec_unsupported (unknown
 * schema/kind/key), config_placeholder_rejected, or
 * setup_spec_invalid. A secret value has no field to live in;
 * credential entries must be references.
 */
export function validateSetupSpec(raw) {
  rejectPlaceholders(raw);
  exactKeys(raw, SPEC_KEYS);
  if (raw.schemaVersion !== 1 || raw.kind !== SETUP_SPEC_KIND) {
    fail("setup_spec_unsupported");
  }
  if (!UUID.test(raw.recipientAgentId ?? "")) fail("setup_spec_invalid");
  exactKeys(raw.helper, HELPER_KEYS);
  if (!SHA256_DIGEST.test(raw.helper.sha256 ?? "")) {
    fail("setup_spec_invalid");
  }
  // Windows bootstrap pin: qualified records the operator's
  // Gate 3 qualification of exactly these helper bytes and
  // codexHome pins the describe spawn; both optional so a
  // legacy/POSIX spec stays valid (and digest-identical),
  // but Windows provision without them fails closed in the
  // bootstrap resolver instead of creating unprotected dirs.
  if (raw.helper.qualified !== undefined &&
      typeof raw.helper.qualified !== "boolean") {
    fail("setup_spec_invalid");
  }
  if (raw.helper.namespaceQualified !== undefined &&
      typeof raw.helper.namespaceQualified !== "boolean") {
    fail("setup_spec_invalid");
  }
  if (raw.helper.namespaceQualified === true &&
      raw.helper.qualified !== true) {
    fail("setup_spec_invalid");
  }
  if (raw.helper.codexHome !== undefined) {
    absolutePath(raw.helper.codexHome);
  }
  exactKeys(raw.credentials, CREDENTIAL_KEYS);
  let credentials;
  try {
    credentials = Object.freeze({
      agentTokenRef: validateCredentialRef(raw.credentials.agentTokenRef),
      nodeTokenRef: validateCredentialRef(raw.credentials.nodeTokenRef),
      poolCredentialRef: raw.credentials.poolCredentialRef === undefined
        ? null
        : validateCredentialRef(raw.credentials.poolCredentialRef),
    });
  } catch (err) {
    // Reference-shape failures are spec failures here; the
    // placeholder code stays distinct for operator clarity.
    if (err?.code === "config_placeholder_rejected") throw err;
    fail("setup_spec_invalid");
  }
  if (raw.aclOwnerSid !== undefined && raw.aclOwnerSid !== null &&
      !SID.test(raw.aclOwnerSid)) {
    fail("setup_spec_invalid");
  }
  return Object.freeze({
    schemaVersion: 1,
    kind: SETUP_SPEC_KIND,
    stateRoot: absolutePath(raw.stateRoot),
    recipientAgentId: raw.recipientAgentId,
    helper: Object.freeze({
      path: absolutePath(raw.helper.path),
      sha256: raw.helper.sha256,
      ...(raw.helper.qualified !== undefined
        ? { qualified: raw.helper.qualified } : {}),
      ...(raw.helper.namespaceQualified !== undefined
        ? { namespaceQualified: raw.helper.namespaceQualified }
        : {}),
      ...(raw.helper.codexHome !== undefined
        ? { codexHome: raw.helper.codexHome } : {}),
    }),
    credentials,
    aclOwnerSid: raw.aclOwnerSid ?? null,
  });
}

/**
 * Stable digest of the validated spec. A re-run whose spec
 * digest differs from the recorded manifest is refused
 * (provision_spec_changed) instead of merging two setups.
 * DPAPI paths enter the digest only as part of the spec the
 * operator supplied; the digest itself reveals nothing.
 */
export const setupSpecDigest = (spec) => `sha256:${hashOfJson(spec)}`;

/** Empty step record for a fresh or resumed manifest. */
export function emptySteps() {
  return Object.fromEntries(SETUP_STEPS.map((step) => [
    step, { state: "pending" },
  ]));
}

/**
 * Assemble the non-runtime setup manifest from allowlisted
 * parts. `complete` is true exactly when every step is done;
 * an incomplete manifest is the resumable partial-failure
 * record, never a runtime config.
 */
export function buildSetupManifest({
  spec, specDigest, steps, protection, createdAtMs, updatedAtMs,
}) {
  const complete = SETUP_STEPS.every(
    (step) => steps[step]?.state === "done");
  return Object.freeze({
    schemaVersion: 1,
    kind: SETUP_MANIFEST_KIND,
    runtime: false,
    specDigest,
    recipientAgentId: spec.recipientAgentId,
    helper: Object.freeze({
      sha256Pinned: spec.helper.sha256,
      ...(spec.helper.qualified === true
        ? { qualified: true } : {}),
      ...(spec.helper.namespaceQualified === true
        ? { namespaceQualified: true } : {}),
    }),
    protection: protection ?? null,
    steps: Object.freeze({ ...steps }),
    complete,
    createdAtMs,
    updatedAtMs,
  });
}

/** Shape-check a manifest read back from disk before trusting it. */
export function isSetupManifest(value) {
  return isPlain(value) && value.schemaVersion === 1 &&
    value.kind === SETUP_MANIFEST_KIND && value.runtime === false &&
    typeof value.specDigest === "string" && isPlain(value.steps) &&
    SETUP_STEPS.every((step) => isPlain(value.steps[step]) &&
      ["pending", "done", "failed"].includes(value.steps[step].state));
}
