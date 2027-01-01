// Clean environment for every Codex spawn/connect (spec §5).
// One path only, mirroring run_in_account semantics: the target home
// is explicit and credential overrides are removed so login cannot
// silently switch account. Values are never read, copied to a log, or
// returned for reporting — only the names removed.
import { Code } from "./contract.mjs";

/** Closed removal list; extend only through qualification (spec §5.2). */
export const CREDENTIAL_OVERRIDES = Object.freeze([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
]);

/**
 * Build the child env for a registered home. Returns
 * { env, cwd, removedNames } where removedNames carries names only.
 */
export function buildCleanEnv(parentEnv, registration) {
  const env = { ...(parentEnv ?? {}) };
  const removedNames = [];
  for (const name of CREDENTIAL_OVERRIDES) {
    if (Object.hasOwn(env, name)) {
      delete env[name];
      removedNames.push(name);
    }
  }
  env.CODEX_HOME = registration.homeRealPath;
  env.CODEX_SQLITE_HOME = registration.homeRealPath;
  return { env, cwd: registration.workspaceCwd, removedNames };
}

/**
 * An already-running app-server may be joined only on positive env
 * provenance: the seam must affirmatively report
 * `envProvenance: "verified"` for the exact process, with a
 * readable env that belongs to the exact home and carries no
 * credential override. Unknown, error or missing provenance is a
 * refusal, never a pass (spec §5.3, W-A3) — an env map whose origin
 * is unproven proves nothing about the process that would be
 * joined. `observedEnv` is a name->present map or env object from
 * the seam; only key presence and the two home values are
 * inspected, never credential values.
 */
export function checkExistingProcessEnv(observedEnv, registration, envProvenance) {
  if (envProvenance !== "verified") {
    return { ok: false, code: Code.ENV_PROVENANCE_UNKNOWN };
  }
  if (!observedEnv || typeof observedEnv !== "object") {
    return { ok: false, code: Code.ENV_UNREADABLE };
  }
  for (const name of CREDENTIAL_OVERRIDES) {
    if (Object.hasOwn(observedEnv, name)) {
      return { ok: false, code: Code.ENV_OVERRIDE_PRESENT };
    }
  }
  if (
    observedEnv.CODEX_HOME !== registration.homeRealPath ||
    observedEnv.CODEX_SQLITE_HOME !== registration.homeRealPath
  ) {
    return { ok: false, code: Code.ENV_UNREADABLE };
  }
  return { ok: true };
}

// Narrow spawn grant (Owner-approved PR #131 hardening): a
// spawned child inherits only the OS variables it needs to start,
// never the daemon's ambient environment. PATH is never inherited
// (an attacker-writable PATH entry must not choose a child
// binary/DLL); it is rebuilt deterministically from SystemRoot.
// USERPROFILE/HOME stay only for the helper's implicit-home
// process comparison; durability/DPAPI children do not get them.
const SPAWN_ENV_ALLOWLIST = [
  "SystemRoot", "WINDIR", "TEMP", "TMP", "COMSPEC", "PATHEXT",
];
const HELPER_ENV_ALLOWLIST = [
  ...SPAWN_ENV_ALLOWLIST, "USERPROFILE", "HOME",
];

function deterministicPath(sourceEnv) {
  const root = sourceEnv?.SystemRoot ?? sourceEnv?.WINDIR;
  return typeof root === "string" && root.length > 0
    ? `${root}\\System32;${root}` : null;
}

function scrubbedSpawnEnv(sourceEnv, allowlist) {
  const env = {};
  for (const name of allowlist) {
    if (sourceEnv?.[name] !== undefined &&
        !CREDENTIAL_OVERRIDES.includes(name)) {
      env[name] = sourceEnv[name];
    }
  }
  const path = deterministicPath(sourceEnv);
  if (path !== null) env.PATH = path;
  return env;
}

/**
 * Minimal env for a spawned child that needs no Codex home
 * (Windows durability helper, DPAPI reader): OS start variables
 * only, deterministic PATH, no daemon secret, no user profile.
 */
export function minimalSpawnEnv(sourceEnv) {
  return scrubbedSpawnEnv(sourceEnv, SPAWN_ENV_ALLOWLIST);
}

/**
 * Allowlist-scrubbed env for spawning the native helper (and,
 * through its own self-scrub, the upstream proxy): narrow
 * inheritance only, credential overrides removed, both Codex
 * homes pinned. Daemon secrets never ride into the helper.
 */
export function scrubbedHelperEnv(sourceEnv, codexHome) {
  const env = scrubbedSpawnEnv(sourceEnv, HELPER_ENV_ALLOWLIST);
  env.CODEX_HOME = codexHome;
  env.CODEX_SQLITE_HOME = codexHome;
  return env;
}
