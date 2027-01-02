// Versioned production launcher config schema (launcher plan v3
// point 3): the single schema the production dependency builder
// consumes for both `run` and `preflight`. It lives at
// `composition.launcher` inside the relay config v1 envelope and
// carries only fields the builder actually consumes — helper
// pin/observation binding, Pool observe endpoint, credential
// references, durability requirement and the session-binding
// status. Claim budget/deadline stay in the gatekeeper config.
//
// Fail closed, with distinct codes:
//   - unknown schemaVersion or unknown key at any level
//       -> config_schema_unsupported
//   - REPLACE_* template placeholder anywhere in the object
//       -> config_placeholder_rejected
//   - any other malformed field -> launcher_config_invalid
// Secrets are references only ({kind:"env",name} or
// {kind:"dpapi-file",path}); a secret value has no field to live
// in. The JSON Schema contract is
// config/launcher-config.schema.json; a contract test keeps its
// property set identical to LAUNCHER_SCHEMA_KEYS below.

export const LAUNCHER_SCHEMA_VERSION = 1;
/**
 * Helper facade protocol version this launcher speaks. This is
 * KANSO's own JSON-envelope ABI (protocol "kanso-native-helper/1"),
 * not an upstream ABI: upstream exposes none. The config value
 * alone qualifies nothing — the builder observes the selected
 * helper's `describe` and only an observed match qualifies.
 */
export const HELPER_ABI_VERSION = 1;
export const HELPER_PROTOCOL = "kanso-native-helper/1";

export const LAUNCHER_SCHEMA_KEYS = Object.freeze({
  launcher: Object.freeze([
    "schemaVersion", "binding", "helper", "pool", "credentials",
    "durability",
  ]),
  binding: Object.freeze([
    "status", "predecessorRegistrationId", "successorApproved",
  ]),
  helper: Object.freeze([
    "path", "sha256", "abiVersion", "qualified", "namespaceQualified",
    "codexHome",
    "codexExecutable", "rolloutPath", "pid", "expectedProcess",
  ]),
  expectedProcess: Object.freeze(["startTime", "executable"]),
  pool: Object.freeze([
    "endpoint", "credentialRef", "timeoutMs", "maxObservationAgeMs",
  ]),
  credentials: Object.freeze(["agentTokenRef", "nodeTokenRef"]),
  credentialRef: Object.freeze(["kind", "name", "path"]),
  durability: Object.freeze(["required"]),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLACEHOLDER = /(^|[^A-Za-z0-9])REPLACE_[A-Z0-9_]+/;
// Absolute on POSIX or Windows (drive/UNC): the config is generated
// on the Windows host, but validated wherever the daemon runs.
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const invalid = () => fail("launcher_config_invalid");
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

function rejectPlaceholders(value) {
  if (typeof value === "string") {
    if (PLACEHOLDER.test(value)) fail("config_placeholder_rejected");
    return;
  }
  if (Array.isArray(value)) { value.forEach(rejectPlaceholders); return; }
  if (isPlain(value)) Object.values(value).forEach(rejectPlaceholders);
}

function exactKeys(raw, allowed) {
  if (!isPlain(raw)) invalid();
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) fail("config_schema_unsupported");
  }
}

function absolutePath(raw, field) {
  if (!isNonEmptyString(raw[field]) || !ABSOLUTE_PATH.test(raw[field])) {
    invalid();
  }
  return raw[field];
}

function intIn(value, fallback, min, max) {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < min || v > max) invalid();
  return v;
}

/** A secret reference: env-var name or DPAPI-protected file path. */
export function validateCredentialRef(raw) {
  exactKeys(raw, LAUNCHER_SCHEMA_KEYS.credentialRef);
  if (raw.kind === "env") {
    if (raw.path !== undefined || !ENV_NAME.test(raw.name ?? "")) invalid();
    return Object.freeze({ kind: "env", name: raw.name });
  }
  if (raw.kind === "dpapi-file") {
    if (raw.name !== undefined) invalid();
    return Object.freeze({
      kind: "dpapi-file", path: absolutePath(raw, "path"),
    });
  }
  invalid();
}

function validateBinding(raw) {
  exactKeys(raw, LAUNCHER_SCHEMA_KEYS.binding);
  if (!["approved", "binding_changed"].includes(raw.status)) invalid();
  if (raw.predecessorRegistrationId !== undefined &&
      raw.predecessorRegistrationId !== null &&
      !UUID.test(raw.predecessorRegistrationId)) invalid();
  if (raw.successorApproved !== undefined &&
      typeof raw.successorApproved !== "boolean") invalid();
  // Contradictory operator intent fails closed instead of guessing:
  // a changed binding with an approved successor must be declared
  // as the approved binding itself, never both at once.
  if (raw.status === "binding_changed" && raw.successorApproved === true) {
    invalid();
  }
  return Object.freeze({
    status: raw.status,
    predecessorRegistrationId: raw.predecessorRegistrationId ?? null,
    successorApproved: raw.successorApproved === true,
  });
}

function validateHelper(raw) {
  exactKeys(raw, LAUNCHER_SCHEMA_KEYS.helper);
  if (!SHA256_DIGEST.test(raw.sha256 ?? "")) invalid();
  if (!Number.isInteger(raw.abiVersion) || raw.abiVersion < 1) invalid();
  if (typeof raw.qualified !== "boolean") invalid();
  if (raw.namespaceQualified !== undefined &&
      typeof raw.namespaceQualified !== "boolean") invalid();
  // A namespace claim without a qualified helper is operator
  // contradiction: fail closed instead of guessing.
  if (raw.namespaceQualified === true && raw.qualified !== true) {
    invalid();
  }
  if (!Number.isInteger(raw.pid) || raw.pid < 1) invalid();
  exactKeys(raw.expectedProcess, LAUNCHER_SCHEMA_KEYS.expectedProcess);
  if (!isNonEmptyString(raw.expectedProcess.startTime) ||
      !isNonEmptyString(raw.expectedProcess.executable)) invalid();
  return Object.freeze({
    path: absolutePath(raw, "path"),
    sha256: raw.sha256,
    abiVersion: raw.abiVersion,
    qualified: raw.qualified,
    namespaceQualified: raw.namespaceQualified === true,
    codexHome: absolutePath(raw, "codexHome"),
    // Absolute path of the Codex executable the helper proxies
    // through. No default ("codex" on PATH is never assumed):
    // a missing/relative value is a config error, fail-closed.
    codexExecutable: absolutePath(raw, "codexExecutable"),
    rolloutPath: absolutePath(raw, "rolloutPath"),
    pid: raw.pid,
    expectedProcess: Object.freeze({
      startTime: raw.expectedProcess.startTime,
      executable: raw.expectedProcess.executable,
    }),
  });
}

function validatePool(raw) {
  exactKeys(raw, LAUNCHER_SCHEMA_KEYS.pool);
  let url;
  try { url = new URL(raw.endpoint); } catch { invalid(); }
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    invalid();
  }
  if (url.username || url.password || url.search || url.hash) invalid();
  return Object.freeze({
    endpoint: url.toString().replace(/\/$/, ""),
    credentialRef: validateCredentialRef(raw.credentialRef),
    timeoutMs: intIn(raw.timeoutMs, 10000, 1000, 60000),
    maxObservationAgeMs: intIn(raw.maxObservationAgeMs, 30000, 1000, 300000),
  });
}

/**
 * Validate `composition.launcher`. Returns null when absent (the
 * Gate 1 shape: no launcher, native/Pool stay unavailable), the
 * frozen launcher config otherwise. Throws coded TypeErrors.
 */
export function validateLauncherConfig(raw) {
  if (raw === undefined) return null;
  rejectPlaceholders(raw);
  exactKeys(raw, LAUNCHER_SCHEMA_KEYS.launcher);
  if (raw.schemaVersion !== LAUNCHER_SCHEMA_VERSION) {
    fail("config_schema_unsupported");
  }
  exactKeys(raw.credentials, LAUNCHER_SCHEMA_KEYS.credentials);
  exactKeys(raw.durability, LAUNCHER_SCHEMA_KEYS.durability);
  if (typeof raw.durability.required !== "boolean") invalid();
  return Object.freeze({
    schemaVersion: LAUNCHER_SCHEMA_VERSION,
    binding: validateBinding(raw.binding),
    helper: validateHelper(raw.helper),
    pool: validatePool(raw.pool),
    credentials: Object.freeze({
      agentTokenRef: validateCredentialRef(raw.credentials.agentTokenRef),
      nodeTokenRef: validateCredentialRef(raw.credentials.nodeTokenRef),
    }),
    durability: Object.freeze({ required: raw.durability.required }),
  });
}
