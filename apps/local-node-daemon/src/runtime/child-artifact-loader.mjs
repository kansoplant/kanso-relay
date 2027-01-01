// Production native child-adapter artifact loader (PR #133
// findings 1b + 5 + execution-closure finding 3, ADR-0051).
// The Windows suspended-create/Job Object
// implementation ships as a separately qualified artifact
// module; this loader is the only production path to it:
//
//   config artifact pin {path, sha256, qualified, root?,
//     manifest: [{path, sha256}, ...]}
//     -> verify the exact entry bytes hash to the pin
//        (unpinned/mismatched bytes are never imported)
//     -> refuse unless the operator recorded qualified:true
//        for that exact digest (config alone qualifies nothing,
//        it only permits loading the pinned bytes)
//     -> verify the WHOLE execution tree: the manifest must
//        list every file under the artifact root with its
//        digest, the tree on disk must match exactly — no
//        extra, missing, altered or symlinked file — and the
//        entry must be in the manifest bound to the entry pin.
//        qualified:true without a manifest fails closed.
//     -> enforce the supported artifact format
//        (child-artifact-format.mjs): one self-contained .mjs
//        entry importing only allowlisted node: builtins, plus
//        pinned .exe/.dll native files; every other file or
//        module resolution outside that closure refuses before
//        execution. The entry then loads from its exact
//        verified bytes via a data: URL — never by path — so
//        replacing the file after verification cannot change
//        the code that runs, and native binaries execute only
//        through the host's digest-re-verifying
//        spawnPinnedNative().
//     -> observe its describe()
//        capability handshake, compare every field
//     -> only then delegate createSuspended.
//
// The artifact root (default: the entry's directory) must be
// self-contained: only pinned files may live there, so runtime
// outputs/markers belong outside it. Any absence or mismatch
// fails closed with a stable code; there is no plain-spawn
// fallback and no test seam in this path (injected
// childAdapter remains the simulated test seam).
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  CHILD_ARTIFACT_FORMAT, assertSupportedArtifactFormat,
  createPinnedNativeHost,
} from "./child-artifact-format.mjs";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export { CHILD_ARTIFACT_FORMAT };

export const CHILD_ADAPTER_PROTOCOL = "kanso-child-adapter/1";
export const CHILD_ADAPTER_ABI_VERSION = 1;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const DESCRIBE_TIMEOUT_MS = 5_000;
const MAX_TREE_FILES = 4096;
const MAX_TREE_DEPTH = 32;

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

const digestOf = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Normalise a manifest-relative path or return null. */
function manifestRelPath(value) {
  if (!isNonEmptyString(value)) return null;
  const rel = value.replaceAll("\\", "/");
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return null;
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return null;
  }
  return rel;
}

/**
 * Validate the manifest shape. Returns a Map of lower-cased
 * relative path -> {path, sha256} (the artifact filesystem is
 * Windows, case-insensitive, so case-only duplicates collide).
 */
function validateManifest(manifest) {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    unavailable("artifact_manifest_missing");
  }
  if (manifest.length > MAX_TREE_FILES) {
    unavailable("artifact_manifest_invalid");
  }
  const entries = new Map();
  for (const entry of manifest) {
    const rel = isPlainObject(entry)
      ? manifestRelPath(entry.path) : null;
    if (rel === null ||
        Object.keys(entry).some((k) => k !== "path" && k !== "sha256") ||
        !SHA256_DIGEST.test(entry.sha256 ?? "") ||
        entries.has(rel.toLowerCase())) {
      unavailable("artifact_manifest_invalid");
    }
    entries.set(rel.toLowerCase(),
      { path: rel, sha256: entry.sha256 });
  }
  return entries;
}

/** Every regular file under root, relative posix paths. */
async function walkArtifactTree(root) {
  const files = [];
  const walk = async (dir, prefix, depth) => {
    if (depth > MAX_TREE_DEPTH) {
      unavailable("artifact_tree_mismatch");
    }
    let dirents;
    try { dirents = await readdir(dir, { withFileTypes: true }); }
    catch { unavailable("artifact_tree_mismatch"); }
    for (const dirent of dirents) {
      const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        await walk(path.join(dir, dirent.name), rel, depth + 1);
      } else if (dirent.isFile()) {
        files.push(rel);
        if (files.length > MAX_TREE_FILES) {
          unavailable("artifact_tree_mismatch");
        }
      } else {
        // Symlink/junction/socket/device: its target is not
        // pinned by the manifest, so it cannot be in the tree.
        unavailable("artifact_tree_mismatch");
      }
    }
  };
  await walk(root, "", 0);
  return files;
}

/**
 * Verify the whole execution tree against the manifest before
 * anything is imported: exact file set (no extra/missing),
 * every digest, entry present and bound to the entry pin.
 * Returns the tree evidence plus the verified manifest facts
 * the format gate and native host bind to.
 */
async function verifyArtifactTree(artifact) {
  const entries = validateManifest(artifact.manifest);
  const root = artifact.root ?? path.dirname(artifact.path);
  if (!isNonEmptyString(root) ||
      !(path.posix.isAbsolute(root) || path.win32.isAbsolute(root))) {
    unavailable("artifact_manifest_invalid");
  }
  const entryRel = path.relative(root, artifact.path)
    .replaceAll("\\", "/");
  if (manifestRelPath(entryRel) === null) {
    unavailable("artifact_manifest_invalid");
  }
  const entryPin = entries.get(entryRel.toLowerCase());
  if (!entryPin || entryPin.sha256 !== artifact.sha256) {
    unavailable("artifact_manifest_invalid");
  }
  const onDisk = await walkArtifactTree(root);
  const diskKeys = new Set(onDisk.map((f) => f.toLowerCase()));
  if (diskKeys.size !== onDisk.length ||
      diskKeys.size !== entries.size ||
      [...diskKeys].some((k) => !entries.has(k))) {
    unavailable("artifact_tree_mismatch");
  }
  const lines = [];
  for (const rel of [...onDisk].sort()) {
    let bytes;
    try { bytes = await readFile(path.join(root, rel)); }
    catch { unavailable("artifact_tree_mismatch"); }
    const digest = digestOf(bytes);
    if (digest !== entries.get(rel.toLowerCase()).sha256) {
      unavailable("artifact_tree_mismatch");
    }
    lines.push(`${rel.toLowerCase()}\0${digest}\n`);
  }
  return Object.freeze({
    fileCount: onDisk.length,
    treeSha256: digestOf(lines.join("")),
    root, entryRel, entries,
  });
}

/**
 * Build the manifest for an artifact tree (operator tooling
 * for recording a qualification): every regular file under
 * root with its digest, sorted. Symlinks reject, as in load.
 */
export async function describeArtifactTree(root) {
  const files = (await walkArtifactTree(root)).sort();
  const manifest = [];
  for (const rel of files) {
    manifest.push(Object.freeze({
      path: rel,
      sha256: digestOf(await readFile(path.join(root, rel))),
    }));
  }
  return Object.freeze(manifest);
}

/**
 * Load + qualify the pinned artifact. Returns the artifact's
 * adapter (asserted by the caller) or throws a coded
 * child_adapter_unavailable with a stable detail:
 * artifact_not_configured / artifact_not_qualified /
 * artifact_digest_mismatch / artifact_manifest_missing /
 * artifact_manifest_invalid / artifact_tree_mismatch /
 * artifact_describe_mismatch / artifact_load_failed /
 * artifact_surface_invalid / artifact_format_unsupported.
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
  if (digestOf(bytes) !== artifact.sha256) {
    unavailable("artifact_digest_mismatch");
  }
  // Qualification is recorded against the exact digest by the
  // operator after the Windows matrix; without it the pinned
  // bytes still do not execute.
  if (artifact.qualified !== true) {
    unavailable("artifact_not_qualified");
  }
  // Whole-tree pin before import: every file in the tree is
  // verified here, not trusted because the entry alone matched.
  const tree = await verifyArtifactTree(artifact);
  // Format gate over the verified manifest + exact entry bytes:
  // resolution outside the pinned closure refuses here, before
  // any artifact code executes.
  const nativeArtifacts = assertSupportedArtifactFormat({
    entryRel: tree.entryRel, entries: tree.entries,
    entryBytes: bytes,
  });
  let mod;
  try {
    // Load the exact verified bytes, never the path: a file
    // replaced after verification cannot change what executes,
    // and a data: module has no relative resolution to escape
    // through. Identical bytes cache to the identical module.
    const url = "data:text/javascript;base64," +
      bytes.toString("base64");
    mod = await withDeadline(import(url),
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
      Promise.resolve().then(() => mod.createChildAdapter({
        platform,
        // Pinned native inventory (relative path + digest) and
        // the only native execution path; the artifact never
        // resolves a native binary itself.
        nativeArtifacts,
        host: createPinnedNativeHost({
          root: tree.root, nativeFiles: nativeArtifacts,
        }),
      })),
      describeTimeoutMs, "artifact_load_failed");
  } catch { unavailable("artifact_load_failed"); }
  if (!adapter || typeof adapter.createSuspended !== "function") {
    unavailable("artifact_surface_invalid");
  }
  return Object.freeze({
    adapter,
    describe: expectedChildAdapterDescribe(platform),
    sha256: artifact.sha256,
    format: CHILD_ARTIFACT_FORMAT,
    nativeArtifacts,
    tree: Object.freeze({
      fileCount: tree.fileCount, treeSha256: tree.treeSha256,
    }),
  });
}
