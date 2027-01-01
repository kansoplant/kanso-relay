// Platform child-spawn adapter (plan v0.5 §2/§4). Crash-safe
// spawn is Windows-first: create suspended, assign to the owned
// kill-on-close Job Object before the child executes, persist
// the creation receipt, only then resume. That needs native
// code, so it sits behind this injectable adapter and the
// default production adapter fails closed until a digest-pinned,
// qualified native artifact is configured and its describe
// handshake observed (child-artifact-loader.mjs) — it never
// falls back to a plain spawn.
import path from "node:path";
import { scrubbedHelperEnv } from "../codex-b/clean-env.mjs";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";
import { loadQualifiedChildAdapter }
  from "./child-artifact-loader.mjs";

export {
  CHILD_ADAPTER_ABI_VERSION, CHILD_ADAPTER_PROTOCOL,
  CHILD_ARTIFACT_FORMAT, describeArtifactTree,
  expectedChildAdapterDescribe, loadQualifiedChildAdapter,
} from "./child-artifact-loader.mjs";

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
 * Default production adapter. With no qualified artifact pin in
 * config it fails closed on every platform (POSIX gets its own
 * contract before any POSIX claim, §4). With an artifact pin
 * ({path, sha256, qualified, root?, manifest}) it loads through
 * the production artifact loader: whole-tree manifest-verified
 * bytes executed from the verified bytes themselves, recorded
 * qualification and an observed describe
 * handshake before any spawn — never
 * a plain-spawn fallback, never the injected test seam.
 * `artifact` may also ride as cfg.ownedRuntime.childAdapter.
 * The artifact itself follows the supported format in
 * child-artifact-format.mjs (ADR-0051): one self-contained
 * .mjs entry exporting describe() and
 * createChildAdapter({platform, nativeArtifacts, host}), where
 * nativeArtifacts is the pinned .exe/.dll inventory and
 * host.spawnPinnedNative(relPath, args, options) is the only
 * native execution path. describe()/createSuspended contract
 * above is unchanged.
 */
export function createDefaultChildAdapter({
  platform = process.platform, artifact = null, cfg = null,
} = {}) {
  const pin = artifact ?? cfg?.ownedRuntime?.childAdapter ?? null;
  let loaded = null;
  return Object.freeze({
    platform,
    get artifactPinned() { return pin !== null; },
    async createSuspended(spec) {
      if (pin === null) {
        fail(RuntimeCode.CHILD_ADAPTER_UNAVAILABLE,
          platform === "win32"
            ? "windows_native_adapter_not_wired"
            : `unsupported_platform_${platform}`);
      }
      loaded ??= loadQualifiedChildAdapter(
        { artifact: pin, platform });
      let qualified;
      try { qualified = await loaded; }
      catch (err) { loaded = null; throw err; }
      let raw;
      try {
        raw = await qualified.adapter.createSuspended(spec);
      } catch (err) {
        // Preserve any created handle for supervisor cleanup.
        if (err && typeof err === "object" && !err.child &&
            raw && typeof raw === "object") err.child = raw;
        throw err;
      }
      try {
        return assertSuspendedInJob(raw);
      } catch (err) {
        if (raw && typeof raw === "object") err.child = raw;
        throw err;
      }
    },
  });
}

/** Named production factory (same loader, explicit intent). */
export function createProductionChildAdapter(options = {}) {
  return createDefaultChildAdapter(options);
}
