// Owned-runtime config (plan v0.5 §7): the operator declaration
// that lets `run`/`run-once` stage setup -> owned launch ->
// registration -> journal/config commit -> preflight -> active
// instead of the pre-bound single_route composition. It carries
// no registration/thread (those do not exist before launch),
// no secret value (credential references only, and the bounded
// registration grant is a reference + expiry, never a cached
// admin credential), and no qualification claim: helper/Pool/
// durability facts are declarations the production factories
// verify or refuse on. Unknown fields reject at every level.
import { validateCredentialRef } from "../launcher/config-schema.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const BARE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOME_BARE_NAME = /^\.codex(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
const SID = /^S-1-\d+(-\d+)+$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLACEHOLDER = /(^|[^A-Za-z0-9])REPLACE_[A-Z0-9_]+/;
const POOL_PROFILE = /^tk[1-9][0-9]*$/;

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const invalid = () => fail("owned_runtime_config_invalid");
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
    if (!allowed.includes(k)) fail("relay_config_unknown_field");
  }
}

function absolutePath(raw, field) {
  if (!isNonEmptyString(raw[field]) || !ABSOLUTE_PATH.test(raw[field])) {
    invalid();
  }
  return raw[field];
}

function credentialRef(raw) {
  try { return validateCredentialRef(raw); }
  catch (err) {
    if (err?.code === "config_placeholder_rejected") throw err;
    invalid();
  }
}

function validatePolicy(raw) {
  exactKeys(raw, ["sandbox", "approval", "networkAccess",
    "mcpServers", "hookTrust"]);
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
    sandbox: raw.sandbox, approval: raw.approval,
    networkAccess: raw.networkAccess,
    mcpServers: Object.freeze([...raw.mcpServers]),
    ...(raw.hookTrust !== undefined ? { hookTrust: raw.hookTrust } : {}),
  });
}

function validateGrant(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["credentialRef", "expiresAtMs", "grantId"]);
  // Bounded authority: an expiry is mandatory. A grant without
  // one would be the indefinite cached admin credential the
  // plan forbids, so it is a config error, not a default.
  if (!Number.isFinite(raw.expiresAtMs)) invalid();
  if (raw.grantId !== undefined && !isNonEmptyString(raw.grantId)) invalid();
  return Object.freeze({
    credentialRef: credentialRef(raw.credentialRef),
    expiresAtMs: raw.expiresAtMs,
    grantId: raw.grantId ?? null,
  });
}

function validatePool(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["endpoint", "credentialRef", "timeoutMs"]);
  let url;
  try { url = new URL(raw.endpoint); } catch { invalid(); }
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    invalid();
  }
  if (url.username || url.password || url.search || url.hash) invalid();
  const timeoutMs = raw.timeoutMs ?? 10000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 ||
      timeoutMs > 60000) invalid();
  return Object.freeze({
    endpoint: url.toString().replace(/\/$/, ""),
    credentialRef: credentialRef(raw.credentialRef),
    timeoutMs,
  });
}

function validateHelper(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["path", "sha256", "qualified", "rolloutPath"]);
  if (!SHA256_DIGEST.test(raw.sha256 ?? "")) invalid();
  if (typeof raw.qualified !== "boolean") invalid();
  return Object.freeze({
    path: absolutePath(raw, "path"),
    sha256: raw.sha256,
    qualified: raw.qualified,
    rolloutPath: absolutePath(raw, "rolloutPath"),
  });
}

function validateChildAdapter(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["path", "sha256", "qualified", "root",
    "manifest"]);
  if (!SHA256_DIGEST.test(raw.sha256 ?? "")) invalid();
  if (typeof raw.qualified !== "boolean") invalid();
  // Whole-tree pin (PR #133 finding 5): a qualified artifact
  // must carry the manifest of every file that will execute
  // (entry + dependencies + native binaries); the loader
  // verifies the tree against it and fails closed without it.
  // An unqualified pin may omit it (it never executes).
  let manifest;
  if (raw.manifest !== undefined) {
    if (!Array.isArray(raw.manifest) ||
        raw.manifest.length === 0) invalid();
    const seen = new Set();
    manifest = Object.freeze(raw.manifest.map((entry) => {
      exactKeys(entry, ["path", "sha256"]);
      const rel = isNonEmptyString(entry.path)
        ? entry.path.replaceAll("\\", "/") : "";
      if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel) ||
          rel.split("/").some(
            (s) => s === "" || s === "." || s === "..") ||
          !SHA256_DIGEST.test(entry.sha256 ?? "") ||
          seen.has(rel.toLowerCase())) {
        invalid();
      }
      seen.add(rel.toLowerCase());
      return Object.freeze({ path: rel, sha256: entry.sha256 });
    }));
  } else if (raw.qualified) {
    invalid();
  }
  return Object.freeze({
    path: absolutePath(raw, "path"),
    sha256: raw.sha256,
    qualified: raw.qualified,
    ...(raw.root !== undefined
      ? { root: absolutePath(raw, "root") } : {}),
    ...(manifest !== undefined ? { manifest } : {}),
  });
}

function validateDurability(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["aclOwnerSid", "aclAllowSystem"]);
  if (!SID.test(raw.aclOwnerSid ?? "")) invalid();
  if (raw.aclAllowSystem !== undefined &&
      typeof raw.aclAllowSystem !== "boolean") invalid();
  return Object.freeze({
    aclOwnerSid: raw.aclOwnerSid,
    aclAllowSystem: raw.aclAllowSystem === true,
  });
}

/**
 * Profile -> account/home mapping (slice A finding 2): the
 * only homes a Pool-leased profile may launch in. Keys are
 * strict tkN; every entry names its own account/home facts;
 * no two profiles share a codexHome/homeIdentity/
 * accountHomeIdentity. Absent mapping is valid config only
 * with an exact profileId (single declared home); launch
 * fails closed pre-spawn for any unmapped leased profile.
 */
function validateProfileHomes(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlain(raw)) invalid();
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > 64) invalid();
  const seen = { codexHome: new Set(), homeIdentity: new Set(),
    accountHomeIdentity: new Set() };
  const out = {};
  for (const [profile, entry] of entries) {
    if (!POOL_PROFILE.test(profile)) invalid();
    exactKeys(entry, ["accountId", "homeIdentity",
      "accountHomeIdentity", "homeRef", "homeBareName",
      "codexHome", "rolloutPath"]);
    for (const f of ["accountId", "homeIdentity",
      "accountHomeIdentity"]) {
      if (!isNonEmptyString(entry[f])) invalid();
    }
    if (!BARE_REF.test(entry.homeRef ?? "") ||
        !HOME_BARE_NAME.test(entry.homeBareName ?? "")) invalid();
    const codexHome = absolutePath(entry, "codexHome");
    for (const [field, value] of [["codexHome", codexHome],
        ["homeIdentity", entry.homeIdentity],
        ["accountHomeIdentity", entry.accountHomeIdentity]]) {
      if (seen[field].has(value)) invalid();
      seen[field].add(value);
    }
    out[profile] = Object.freeze({
      accountId: entry.accountId,
      homeIdentity: entry.homeIdentity,
      accountHomeIdentity: entry.accountHomeIdentity,
      homeRef: entry.homeRef, homeBareName: entry.homeBareName,
      codexHome,
      ...(entry.rolloutPath !== undefined
        ? { rolloutPath: absolutePath(entry, "rolloutPath") }
        : {}),
    });
  }
  return Object.freeze(out);
}

/** Validate the optional `ownedRuntime` object; null when absent. */
export function validateOwnedRuntimeConfig(raw) {
  if (raw === undefined || raw === null) return null;
  rejectPlaceholders(raw);
  exactKeys(raw, [
    "version", "stateRoot", "nodeId", "accountId", "profileId",
    "homeIdentity", "accountHomeIdentity", "homeRef", "workspaceRef",
    "homeBareName", "codexHome", "cwd", "executable", "model",
    "allowedModels", "policy", "providerVersionPin",
    "registrationGrant", "pool", "helper", "childAdapter",
    "profileHomes",
    "durability",
    "approveOutstandingCheckWrite",
  ]);
  if (raw.version !== 1) fail("owned_runtime_config_version_unsupported");
  if (!UUID.test(raw.nodeId ?? "")) invalid();
  for (const f of ["accountId", "homeIdentity", "accountHomeIdentity",
    "model", "providerVersionPin"]) {
    if (!isNonEmptyString(raw[f])) invalid();
  }
  if (raw.profileId !== undefined && raw.profileId !== null &&
      !POOL_PROFILE.test(raw.profileId)) {
    invalid();
  }
  const profileHomes = validateProfileHomes(raw.profileHomes);
  if (profileHomes && raw.profileId &&
      !profileHomes[raw.profileId]) invalid();
  if (!BARE_REF.test(raw.homeRef ?? "") ||
      !BARE_REF.test(raw.workspaceRef ?? "")) invalid();
  if (!HOME_BARE_NAME.test(raw.homeBareName ?? "")) invalid();
  if (!Array.isArray(raw.allowedModels) ||
      raw.allowedModels.length === 0 ||
      !raw.allowedModels.every(isNonEmptyString) ||
      !raw.allowedModels.includes(raw.model)) invalid();
  if (raw.approveOutstandingCheckWrite !== undefined &&
      typeof raw.approveOutstandingCheckWrite !== "boolean") invalid();
  return Object.freeze({
    version: 1,
    stateRoot: absolutePath(raw, "stateRoot"),
    nodeId: raw.nodeId,
    accountId: raw.accountId,
    profileId: raw.profileId ?? null,
    homeIdentity: raw.homeIdentity,
    accountHomeIdentity: raw.accountHomeIdentity,
    homeRef: raw.homeRef,
    workspaceRef: raw.workspaceRef,
    homeBareName: raw.homeBareName,
    codexHome: absolutePath(raw, "codexHome"),
    cwd: absolutePath(raw, "cwd"),
    executable: absolutePath(raw, "executable"),
    model: raw.model,
    allowedModels: Object.freeze([...raw.allowedModels]),
    policy: validatePolicy(raw.policy),
    providerVersionPin: raw.providerVersionPin,
    registrationGrant: validateGrant(raw.registrationGrant),
    pool: validatePool(raw.pool),
    helper: validateHelper(raw.helper),
    childAdapter: validateChildAdapter(raw.childAdapter),
    durability: validateDurability(raw.durability),
    profileHomes,
    approveOutstandingCheckWrite:
      raw.approveOutstandingCheckWrite === true,
  });
}

/** Supervisor requested facts from validated owned config. */
export function requestedFromOwnedConfig(cfg) {
  const owned = cfg.ownedRuntime;
  return Object.freeze({
    agentId: cfg.recipientAgentId,
    accountId: owned.accountId,
    ...(owned.profileId ? { profileId: owned.profileId } : {}),
    ...(owned.profileHomes
      ? { profileHomes: owned.profileHomes } : {}),
    accountHomeIdentity: owned.accountHomeIdentity,
    homeRef: owned.homeRef, homeBareName: owned.homeBareName,
    homeIdentity: owned.homeIdentity,
    codexHome: owned.codexHome,
    cwd: owned.cwd,
    executable: owned.executable,
    model: owned.model,
    // Supervisor records the approval policy as requested; the
    // full policy object rides the final composition config.
    policy: owned.policy.approval,
  });
}
