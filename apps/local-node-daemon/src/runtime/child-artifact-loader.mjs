// Production native child-adapter artifact loader (PR #133
// finding 1b). The Windows suspended-create/Job Object
// implementation ships as a separately qualified artifact
// module; this loader is the only production path to it:
//
//   config artifact pin {path, sha256, qualified}
//     -> verify the exact file bytes hash to the pin
//        (unpinned/mismatched bytes are never imported)
//     -> refuse unless the operator recorded qualified:true
//        for that exact digest (config alone qualifies nothing,
//        it only permits loading the pinned bytes)
//     -> import the pinned module, observe its describe()
//        capability handshake, compare every field
//     -> only then delegate createSuspended.
//
// Any absence or mismatch fails closed with a stable code; there
// is no plain-spawn fallback and no test seam in this path
// (injected childAdapter remains the simulated test seam).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export const CHILD_ADAPTER_PROTOCOL = "kanso-child-adapter/1";
export const CHILD_ADAPTER_ABI_VERSION = 1;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const DESCRIBE_TIMEOUT_MS = 5_000;

const unavailable = (detail) =>
  fail(RuntimeCode.CHILD_ADAPTER_UNAVAILABLE, detail);

/** The exact describe a qualified artifact must report. */
export function expectedChildAdapterDescribe(platform) {
  return Object.freeze({
    protocol: CHILD_ADAPTER_PROTOCOL,
    abiVersion: CHILD_ADAPTER_ABI_VERSION,
    platform,
    capabilities: Object.freeze({
      createSuspended: true,
      jobObject: true,
      killOnClose: true,
      stdio: true,
      verifyExit: true,
    }),
  });
}

function describeMatches(describe, platform) {
  if (!isPlainObject(describe)) return false;
  const expected = expectedChildAdapterDescribe(platform);
  const keys = Object.keys(describe).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (keys.length !== expectedKeys.length ||
      keys.some((k, i) => k !== expectedKeys[i])) return false;
  if (describe.protocol !== expected.protocol ||
      describe.abiVersion !== expected.abiVersion ||
      describe.platform !== expected.platform ||
      !isPlainObject(describe.capabilities)) return false;
  const capKeys = Object.keys(describe.capabilities).sort();
  const expectedCapKeys = Object.keys(expected.capabilities).sort();
  return capKeys.length === expectedCapKeys.length &&
    capKeys.every((k, i) => k === expectedCapKeys[i] &&
      describe.capabilities[k] === true);
}

async function withDeadline(promise, timeoutMs, detail) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(
          Object.assign(new Error(detail), { detail })), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally { clearTimeout(timer); }
}

/**
 * Load + qualify the pinned artifact. Returns the artifact's
 * adapter (asserted by the caller) or throws a coded
 * child_adapter_unavailable with a stable detail:
 * artifact_not_configured / artifact_not_qualified /
 * artifact_digest_mismatch / artifact_describe_mismatch /
 * artifact_load_failed / artifact_surface_invalid.
 */
export async function loadQualifiedChildAdapter({
  artifact, platform = process.platform,
  describeTimeoutMs = DESCRIBE_TIMEOUT_MS,
} = {}) {
  if (!isPlainObject(artifact) ||
      !isNonEmptyString(artifact.path) ||
      !(path.posix.isAbsolute(artifact.path) ||
        path.win32.isAbsolute(artifact.path)) ||
      !SHA256_DIGEST.test(artifact.sha256 ?? "")) {
    unavailable("artifact_not_configured");
  }
  if (platform !== "win32") {
    unavailable(`unsupported_platform_${platform}`);
  }
  // Digest first: bytes that do not hash to the pin are never
  // imported, whatever the config claims about them.
  let bytes;
  try { bytes = await readFile(artifact.path); }
  catch { unavailable("artifact_missing"); }
  const digest = `sha256:${createHash("sha256")
    .update(bytes).digest("hex")}`;
  if (digest !== artifact.sha256) {
    unavailable("artifact_digest_mismatch");
  }
  // Qualification is recorded against the exact digest by the
  // operator after the Windows matrix; without it the pinned
  // bytes still do not execute.
  if (artifact.qualified !== true) {
    unavailable("artifact_not_qualified");
  }
  let mod;
  try {
    const url = pathToFileURL(artifact.path);
    // Bind the module cache entry to the verified digest so a
    // replaced file can never serve a stale qualified module.
    url.searchParams.set("sha256", artifact.sha256.slice(7));
    mod = await withDeadline(import(url.href),
      describeTimeoutMs, "artifact_load_failed");
  } catch { unavailable("artifact_load_failed"); }
  if (typeof mod?.describe !== "function" ||
      typeof mod?.createChildAdapter !== "function") {
    unavailable("artifact_surface_invalid");
  }
  let describe;
  try {
    describe = await withDeadline(
      Promise.resolve().then(() => mod.describe()),
      describeTimeoutMs, "artifact_describe_mismatch");
  } catch { unavailable("artifact_describe_mismatch"); }
  if (!describeMatches(describe, platform)) {
    unavailable("artifact_describe_mismatch");
  }
  let adapter;
  try {
    adapter = await withDeadline(
      Promise.resolve().then(() => mod.createChildAdapter({ platform })),
      describeTimeoutMs, "artifact_load_failed");
  } catch { unavailable("artifact_load_failed"); }
  if (!adapter || typeof adapter.createSuspended !== "function") {
    unavailable("artifact_surface_invalid");
  }
  return Object.freeze({
    adapter,
    describe: expectedChildAdapterDescribe(platform),
    sha256: artifact.sha256,
  });
}
