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

const HELPER_ENV_ALLOWLIST = [
  "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE",
  "HOME", "LANG", "LC_ALL", "COMSPEC", "PATHEXT",
  "NUMBER_OF_PROCESSORS",
];

/**
 * Allowlist-scrubbed env for spawning the native helper (and,
 * through its own self-scrub, the upstream proxy): allowlisted
 * inheritance only, credential overrides removed, both Codex
 * homes pinned. Daemon secrets never ride into the helper.
 */
export function scrubbedHelperEnv(sourceEnv, codexHome) {
  const env = {};
  for (const name of HELPER_ENV_ALLOWLIST) {
    if (sourceEnv?.[name] !== undefined &&
        !CREDENTIAL_OVERRIDES.includes(name)) {
      env[name] = sourceEnv[name];
    }
  }
  env.CODEX_HOME = codexHome;
  env.CODEX_SQLITE_HOME = codexHome;
  return env;
}
