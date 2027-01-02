// Owned-runtime config v2 (plan v0.7 §6/§9.4): Pool and
// profileHomes are gone; accounts live in isolated
// `accountGroups` (groupId/binding/stateRoot/accounts[] with
// accountId/label/home/enabled) and the daemon reserves them
// locally. Config v1 (any Pool/profileHomes shape) is refused
// with a migration code — there is no dual-mode selection.
// It carries no registration/thread, no secret value
// (credential references only; the bounded registration
// grant is a reference + expiry, never a cached admin
// credential) and no qualification claim. Unknown fields
// reject at every level. The top-level home facts name the
// binding's current account and must match exactly one
// account in the binding's group.
import { validateCredentialRef } from "../launcher/config-schema.mjs";
import {
  canonicalPathKey, validateAccountGroups,
} from "./account-groups.mjs";
import { resolveAccountHomeFacts }
  from "./account-home-facts.mjs";
import { canonicalizeAccountHome }
  from "./account-identity.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const BARE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOME_BARE_NAME = /^\.codex(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?$/;
const SID = /^S-1-\d+(-\d+)+$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const PLACEHOLDER = /(^|[^A-Za-z0-9])REPLACE_[A-Z0-9_]+/;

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

function validateHelper(raw) {
  if (raw === undefined || raw === null) return null;
  exactKeys(raw, ["path", "sha256", "qualified",
    "namespaceQualified", "rolloutPath"]);
  if (!SHA256_DIGEST.test(raw.sha256 ?? "")) invalid();
  if (typeof raw.qualified !== "boolean") invalid();
  if (raw.namespaceQualified !== undefined &&
      typeof raw.namespaceQualified !== "boolean") invalid();
  if (raw.namespaceQualified === true && raw.qualified !== true) {
    invalid();
  }
  return Object.freeze({
    path: absolutePath(raw, "path"),
    sha256: raw.sha256,
    qualified: raw.qualified,
    namespaceQualified: raw.namespaceQualified === true,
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

/** Validate the optional `ownedRuntime` object; null when absent. */
export function validateOwnedRuntimeConfig(raw) {
  if (raw === undefined || raw === null) return null;
  rejectPlaceholders(raw);
  // v1/Pool shapes refuse with migration guidance, before the
  // unknown-field check, so the operator sees the one action:
  // declare accountGroups (plan v0.7 §6), delete pool and
  // profileHomes, bump ownedRuntime.version to 2.
  if (raw.version === 1 || "pool" in raw ||
      "profileHomes" in raw || "profileId" in raw) {
    fail("owned_runtime_config_v1_pool_migration_required");
  }
  exactKeys(raw, [
    "version", "stateRoot", "nodeId", "accountId",
    "homeIdentity", "accountHomeIdentity", "homeRef", "workspaceRef",
    "homeBareName", "codexHome", "cwd", "executable", "model",
    "allowedModels", "policy", "providerVersionPin",
    "registrationGrant", "accountGroups", "helper",
    "childAdapter", "durability",
    "approveOutstandingCheckWrite",
  ]);
  if (raw.version !== 2) fail("owned_runtime_config_version_unsupported");
  if (!UUID.test(raw.nodeId ?? "")) invalid();
  for (const f of ["accountId", "homeIdentity", "accountHomeIdentity",
    "model", "providerVersionPin"]) {
    if (!isNonEmptyString(raw[f])) invalid();
  }
  const accountGroups = validateAccountGroups(raw.accountGroups);
  // The binding's declared current account/home must be one
  // declared group account, canonical-home identical; an
  // undeclared or aliased home never launches.
  const declared = accountGroups.flatMap((g) =>
    g.accounts.map((a) => ({ group: g, account: a })))
    .filter(({ account }) => account.accountId === raw.accountId);
  if (declared.length !== 1) invalid();
  const declaredHome = canonicalPathKey(declared[0].account.home);
  const configHome = canonicalPathKey(
    absolutePath(raw, "codexHome"));
  if (declaredHome.path !== configHome.path &&
      !(declaredHome.inodeKey &&
        declaredHome.inodeKey === configHome.inodeKey)) {
    invalid();
  }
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
    version: 2,
    stateRoot: absolutePath(raw, "stateRoot"),
    nodeId: raw.nodeId,
    accountId: raw.accountId,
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
    accountGroups,
    helper: validateHelper(raw.helper),
    childAdapter: validateChildAdapter(raw.childAdapter),
    durability: validateDurability(raw.durability),
    approveOutstandingCheckWrite:
      raw.approveOutstandingCheckWrite === true,
  });
}

/**
 * Supervisor requested facts from validated owned config.
 * Carries the binding group's account declaration
 * (accountId/home per account) so the supervisor resolves
 * the reservation-selected account's home from exactly
 * that group — other groups' homes never ride the launch
 * record. `account` (a selected group account) overrides
 * the declared current account/home.
 */
export function requestedFromOwnedConfig(cfg, account = null) {
  const owned = cfg.ownedRuntime;
  const group = owned.accountGroups.find((g) =>
    g.accounts.some(
      (a) => a.accountId === (account?.accountId ??
        owned.accountId))) ?? null;
  const canonicalHome = (home) => {
    try {
      return canonicalizeAccountHome(home).canonicalHome;
    } catch { return home; }
  };
  // A selected non-declared account resolves its OWN home
  // facts (P1-6); the declared account's identities are
  // never returned for another account/home.
  let facts = {
    accountHomeIdentity: owned.accountHomeIdentity,
    homeRef: owned.homeRef, homeBareName: owned.homeBareName,
    homeIdentity: owned.homeIdentity,
    codexHome: canonicalHome(owned.codexHome),
  };
  if (account && account.accountId !== owned.accountId) {
    const declared = {
      accountId: owned.accountId, codexHome: owned.codexHome,
      homeIdentity: owned.homeIdentity,
      accountHomeIdentity: owned.accountHomeIdentity,
      homeRef: owned.homeRef, homeBareName: owned.homeBareName,
      rolloutPath: owned.helper?.rolloutPath ?? null,
    };
    const resolved = resolveAccountHomeFacts({
      group, account, declared });
    facts = {
      accountHomeIdentity: resolved.accountHomeIdentity,
      homeRef: resolved.homeRef,
      homeBareName: resolved.homeBareName,
      homeIdentity: resolved.homeIdentity,
      codexHome: resolved.codexHome,
    };
  }
  return Object.freeze({
    agentId: cfg.recipientAgentId,
    accountId: account?.accountId ?? owned.accountId,
    groupId: group?.groupId ?? null,
    accountGroups: group ? Object.freeze([Object.freeze({
      groupId: group.groupId, binding: group.binding,
      accounts: Object.freeze(group.accounts.map((a) =>
        Object.freeze({ accountId: a.accountId,
          home: canonicalHome(a.home) }))),
    })]) : undefined,
    ...facts,
    cwd: owned.cwd,
    executable: owned.executable,
    model: owned.model,
    // Supervisor records the approval policy as requested; the
    // full policy object rides the final composition config.
    policy: owned.policy.approval,
  });
}
