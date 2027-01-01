// Observed helper capability handshake (PR #131 finding 11).
//
// Qualification is an observation, not a config self-assertion:
// the builder first matches the helper file digest (never execute
// unpinned bytes), then spawns the pinned helper's nonmutating
// `describe` op bounded to 5s with a scrubbed environment, then
// compares every reported field — facade protocol/ABI, upstream
// pin, native linkage, Relaycast build-dependency vs client
// instantiation, session mode, Hide, loaded-only, platform,
// inspection and the exact op list — against what this launcher
// requires. Any mismatch holds before any native or server write.
//
// `abiVersion` is KANSO's own facade protocol version
// ("kanso-native-helper/1"); upstream exposes no ABI and none is
// invented for it. The Relaycast Rust client SDK is present in
// the upstream build graph (lib-only, Apache-2.0) but is never
// instantiated: describe must say exactly that, never a bare
// `relaycast: false`.
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";

import { UPSTREAM_PIN } from "../codex-b/contract.mjs";
import { scrubbedHelperEnv } from "../codex-b/clean-env.mjs";
import { HELPER_ABI_VERSION, HELPER_PROTOCOL } from "./config-schema.mjs";

export { HELPER_ABI_VERSION, HELPER_PROTOCOL };

/** Exact op surface the facade must report, in dispatch order. */
export const HELPER_OPS = Object.freeze([
  "describe", "loadedThreads", "readThread", "sendIfLoaded",
  "rolloutState", "observeReceipt", "inspectByHandle", "lockHold",
  "appendWriteThrough", "flushFile", "createProtected",
  "writeAnchorTmp", "flushAnchorTmp", "moveReplace", "readAnchor",
  "removeTmp", "verifyProcess", "childSpawn",
]);

export const DESCRIBE_TIMEOUT_MS = 5_000;

const DESCRIBE_KEYS = Object.freeze([
  "protocol", "abiVersion", "helper", "repository", "revision",
  "features", "nativeLinked", "upstreamCrate",
  "relaycastBuildDependency", "relaycastClientInstantiated",
  "sessionMode", "hide", "loadedOnly", "platform", "inspection",
  "inspectionAvailable", "ops",
]);

/** The exact describe this launcher requires for `platform`. */
export function expectedHelperDescribe(platform) {
  return Object.freeze({
    protocol: HELPER_PROTOCOL,
    abiVersion: HELPER_ABI_VERSION,
    helper: "kanso-native-helper",
    repository: UPSTREAM_PIN.repository,
    revision: UPSTREAM_PIN.revision,
    features: UPSTREAM_PIN.features,
    nativeLinked: true,
    upstreamCrate: UPSTREAM_PIN.crate,
    relaycastBuildDependency: true,
    relaycastClientInstantiated: false,
    sessionMode: "existing-proxy",
    hide: "Never",
    loadedOnly: true,
    platform,
    inspection: "handle",
    inspectionAvailable: platform === "win32",
    ops: HELPER_OPS,
  });
}

const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);

/**
 * Strict shape: exactly the known keys, each of the right type.
 * Extra/missing/mistyped fields are a capability mismatch, never
 * silently ignored — a helper speaking a different facade must
 * not be qualified by the fields that happen to line up.
 */
function shapeOk(describe) {
  if (!isPlain(describe)) return false;
  const keys = Object.keys(describe).sort();
  const expectedKeys = [...DESCRIBE_KEYS].sort();
  if (keys.length !== expectedKeys.length ||
      keys.some((k, i) => k !== expectedKeys[i])) {
    return false;
  }
  const strings = [
    "protocol", "helper", "repository", "revision", "features",
    "upstreamCrate", "sessionMode", "hide", "platform", "inspection",
  ];
  const booleans = [
    "nativeLinked", "relaycastBuildDependency",
    "relaycastClientInstantiated", "loadedOnly",
    "inspectionAvailable",
  ];
  return strings.every((k) => typeof describe[k] === "string" &&
      describe[k].length > 0) &&
    booleans.every((k) => typeof describe[k] === "boolean") &&
    Number.isInteger(describe.abiVersion) &&
    Array.isArray(describe.ops) &&
    describe.ops.every((op) => typeof op === "string");
}

/**
 * Compare an observed describe against the required capability.
 * Returns null when it qualifies, else the blocker code:
 * `helper_abi_unsupported` for a facade ABI this launcher does
 * not speak (observed or config-declared), otherwise
 * `helper_capability_mismatch`.
 */
export function validateHelperDescribe(describe, {
  platform, configAbiVersion,
} = {}) {
  if (configAbiVersion !== HELPER_ABI_VERSION ||
      (Number.isInteger(describe?.abiVersion) &&
        describe.abiVersion !== HELPER_ABI_VERSION)) {
    return "helper_abi_unsupported";
  }
  if (!shapeOk(describe)) return "helper_capability_mismatch";
  const expected = expectedHelperDescribe(platform);
  for (const key of DESCRIBE_KEYS) {
    if (key === "ops") {
      if (describe.ops.length !== expected.ops.length ||
          describe.ops.some((op, i) => op !== expected.ops[i])) {
        return "helper_capability_mismatch";
      }
    } else if (describe[key] !== expected[key]) {
      return "helper_capability_mismatch";
    }
  }
  return null;
}

function defaultRunDescribe({ helperPath, env, timeoutMs }) {
  const result = spawnSync(helperPath, [], {
    input: JSON.stringify({ op: "describe" }),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    // Narrow spawn grant: never inherit the daemon's cwd.
    cwd: dirname(helperPath),
    env,
  });
  if (result.error || result.status !== 0) {
    throw new Error("helper describe spawn failed");
  }
  const envelope = JSON.parse(result.stdout.trim().split("\n").at(-1));
  if (!envelope?.ok || !isPlain(envelope.result)) {
    throw new Error("helper describe refused");
  }
  return envelope.result;
}

/**
 * Spawn `describe` on the already digest-matched helper and
 * validate it. The caller owns the digest-first ordering; this
 * function must never be called on unpinned bytes. `runDescribe`
 * is a test injection point (simulated helper); production uses
 * the bounded spawn above. Returns {describe, blocker} where
 * blocker is null only on a full capability match; a spawn,
 * timeout or unparseable reply is `helper_describe_unavailable`
 * with describe null.
 */
export function observeHelperDescribe({
  helperPath, codexHome, platform, configAbiVersion,
  env = process.env, timeoutMs = DESCRIBE_TIMEOUT_MS,
  runDescribe = null,
} = {}) {
  // spawnSync timeout 0 means "no timeout": never let a bad
  // override unbound the describe spawn.
  const boundedTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs : DESCRIBE_TIMEOUT_MS;
  let describe;
  try {
    describe = (runDescribe ?? defaultRunDescribe)({
      helperPath,
      env: scrubbedHelperEnv(env, codexHome),
      timeoutMs: boundedTimeoutMs,
    });
  } catch {
    return { describe: null, blocker: "helper_describe_unavailable" };
  }
  if (!isPlain(describe)) {
    return { describe: null, blocker: "helper_describe_unavailable" };
  }
  const blocker = validateHelperDescribe(describe, {
    platform, configAbiVersion,
  });
  return {
    describe: blocker === null
      ? Object.freeze({ ...describe, ops: Object.freeze([...describe.ops]) })
      : describe,
    blocker,
  };
}
