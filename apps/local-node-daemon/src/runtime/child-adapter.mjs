// Platform child-spawn adapter (plan v0.5 §2/§4). Crash-safe
// spawn is Windows-first: create suspended, assign to the owned
// kill-on-close Job Object before the child executes, persist
// the creation receipt, only then resume. That needs native
// code, so it sits behind this injectable adapter and the
// default production adapter fails closed on every platform
// until the native implementation is wired and qualified —
// it never falls back to a plain spawn.
import path from "node:path";
import { scrubbedHelperEnv } from "../codex-b/clean-env.mjs";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";

const isAbsoluteAny = (p) =>
  isNonEmptyString(p) &&
  (path.posix.isAbsolute(p) || path.win32.isAbsolute(p));

/**
 * Validate the spawn spec and build the scrubbed constructed
 * environment: absolute executable, pinned cwd, selected
 * CODEX_HOME (home + sqlite binding), no inherited secrets.
 */
export function buildSpawnSpec({ requested, args, sourceEnv }) {
  for (const field of ["executable", "cwd", "codexHome"]) {
    if (!isAbsoluteAny(requested?.[field])) {
      fail(RuntimeCode.CHILD_SPEC_INVALID, field);
    }
  }
  if (!Array.isArray(args) ||
      args.some((a) => !isNonEmptyString(a))) {
    fail(RuntimeCode.CHILD_SPEC_INVALID, "args");
  }
  return Object.freeze({
    executable: requested.executable,
    args: Object.freeze([...args]),
    cwd: requested.cwd,
    codexHome: requested.codexHome,
    env: Object.freeze(
      scrubbedHelperEnv(sourceEnv ?? {}, requested.codexHome)),
  });
}

/**
 * Adapter contract (native Windows implementation, simulated
 * in tests):
 *   createSuspended(spec) -> child {
 *     pid, creationIdentity, suspended:true, jobAssigned:true,
 *     resume(), terminateTree(), verifyExit() -> boolean }
 * terminateTree kills the Job Object tree (descendants
 * included); verifyExit proves child + descendant exit.
 */
export function assertChildAdapter(adapter) {
  if (!adapter || typeof adapter.createSuspended !== "function") {
    fail(RuntimeCode.CHILD_ADAPTER_UNAVAILABLE, "adapter_surface");
  }
  return adapter;
}

export function assertSuspendedInJob(child) {
  if (!child || !Number.isInteger(child.pid) || child.pid < 1 ||
      !isNonEmptyString(child.creationIdentity) ||
      child.suspended !== true || child.jobAssigned !== true ||
      typeof child.resume !== "function" ||
      typeof child.terminateTree !== "function" ||
      typeof child.verifyExit !== "function") {
    fail(RuntimeCode.CHILD_NOT_SUSPENDED_IN_JOB);
  }
  return child;
}

/**
 * Default production adapter: fail closed. POSIX gets its own
 * contract before any POSIX claim (§4); Windows needs the
 * qualified native suspended-create/Job Object implementation
 * injected explicitly. No silent plain-spawn fallback.
 */
export function createDefaultChildAdapter({
  platform = process.platform,
} = {}) {
  return Object.freeze({
    platform,
    async createSuspended() {
      fail(RuntimeCode.CHILD_ADAPTER_UNAVAILABLE,
        platform === "win32"
          ? "windows_native_adapter_not_wired"
          : `unsupported_platform_${platform}`);
    },
  });
}
