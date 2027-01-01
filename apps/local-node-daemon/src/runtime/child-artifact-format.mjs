// Supported child-adapter artifact format (PR #133 finding 3,
// ADR-0051). The manifest alone pinned a directory listing while
// import(path) left module resolution unrestricted, so the
// execution closure could leave the pinned tree. The supported
// format is therefore deliberately narrow and fail-closed:
//
//   - exactly one executable JS module: the manifest entry,
//     a single self-contained `.mjs` file. No other JS/JSON/
//     WASM/addon file may ride in the tree.
//   - the only other files allowed are native binaries
//     (`.exe` / `.dll`), pinned by digest in the manifest.
//   - the entry may statically import only an allowlist of
//     `node:` builtins that cannot load code or spawn processes.
//     Dynamic import, import.meta, require/createRequire, eval,
//     Function, dlopen and friends are refused by a conservative
//     source scan over the exact verified bytes, before any of
//     those bytes execute. The scan is a format-conformance
//     gate, not a sandbox: qualified artifact code runs
//     in-process and qualification of the pinned bytes remains
//     the trust decision (ADR-0051).
//   - native code is never resolved by the artifact itself.
//     The host hands the artifact the pinned native inventory
//     (manifest-relative path + digest, never an absolute path
//     to resolve) and a spawnPinnedNative() that re-verifies
//     every native digest immediately before spawning the one
//     pinned `.exe` it names, shell-free.
//
// The loader executes the entry from its verified bytes via a
// data: URL, so replacing the entry file after verification
// cannot change the code that runs.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export const CHILD_ARTIFACT_FORMAT =
  "kanso-child-adapter-artifact/1";
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

/**
 * Builtins a conforming entry may import: data/filesystem and
 * pure computation only. Anything that loads code, spawns,
 * reaches the network or inspects the process (child_process,
 * module, vm, worker_threads, net/http, inspector, ...) is
 * outside the format; native execution goes through the host.
 */
const ALLOWED_BUILTINS = new Set([
  "node:buffer", "node:crypto", "node:events", "node:fs",
  "node:fs/promises", "node:os", "node:path", "node:path/posix",
  "node:path/win32", "node:stream", "node:stream/promises",
  "node:timers", "node:timers/promises", "node:url",
  "node:util", "node:util/types",
]);

// Conservative token scan: these spellings are refused anywhere
// in the source, strings and comments included. A conforming
// artifact is written/bundled to the format, so a false positive
// is a format revision, never a silent pass.
const FORBIDDEN_SOURCE = [
  /\bimport\s*\(/, /\bimport\s*\.\s*meta\b/,
  /\brequire\b/, /\bcreateRequire\b/, /\beval\b/,
  /\bFunction\b/, /\bdlopen\b/, /\bmainModule\b/,
  /\bfetch\b/, /\bWebAssembly\b/, /\bWorker\b/,
  /process\s*\.\s*binding\b/,
  /\.\s*constructor\b/, /\[\s*(["'`])constructor\1\s*\]/,
  // Identifier unicode escapes (ev\u0061l) would spell a
  // forbidden name past the token scan.
  /\\u[0-9a-fA-F]{4}/, /\\u\{[0-9a-fA-F]+\}/,
];

const formatRefused = () => fail(
  RuntimeCode.CHILD_ADAPTER_UNAVAILABLE,
  "artifact_format_unsupported");

const nativeRefused = (detail) => fail(
  RuntimeCode.CHILD_ADAPTER_UNAVAILABLE, detail);

const digestOf = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Scan the exact entry bytes for format conformance. */
function scanEntrySource(entryBytes) {
  if (entryBytes.length > MAX_ENTRY_BYTES) formatRefused();
  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true })
      .decode(entryBytes);
  } catch { formatRefused(); }
  if (source.includes("\0")) formatRefused();
  for (const pattern of FORBIDDEN_SOURCE) {
    if (pattern.test(source)) formatRefused();
  }
  // Every static specifier (import/export ... from "x" and bare
  // import "x") must be an allowlisted builtin. Relative,
  // absolute, file:/data: and bare package specifiers — the
  // resolutions that left the pinned tree — all refuse here,
  // before execution.
  const specifiers = [
    ...source.matchAll(/\bfrom\s*(["'])([^"'\n]+)\1/g),
    ...source.matchAll(/\bimport\s*(["'])([^"'\n]+)\1/g),
  ];
  for (const [, , specifier] of specifiers) {
    if (!ALLOWED_BUILTINS.has(specifier)) formatRefused();
  }
}

/**
 * Enforce the format over a verified manifest. `entries` is the
 * loader's Map of lower-cased relative path -> {path, sha256};
 * `entryRel` is the entry's manifest-relative path. Returns the
 * pinned native inventory [{path, sha256}] (possibly empty).
 */
export function assertSupportedArtifactFormat({
  entryRel, entries, entryBytes,
}) {
  if (!entryRel.toLowerCase().endsWith(".mjs")) formatRefused();
  const nativeFiles = [];
  for (const entry of entries.values()) {
    if (entry.path.toLowerCase() === entryRel.toLowerCase()) {
      continue;
    }
    const lower = entry.path.toLowerCase();
    if (!lower.endsWith(".exe") && !lower.endsWith(".dll")) {
      // A second JS/JSON/WASM/addon/data file is outside the
      // supported format: only the entry's verified bytes and
      // pinned native binaries may execute.
      formatRefused();
    }
    nativeFiles.push(Object.freeze({
      path: entry.path, sha256: entry.sha256,
    }));
  }
  nativeFiles.sort((a, b) => (a.path < b.path ? -1 : 1));
  scanEntrySource(entryBytes);
  return Object.freeze(nativeFiles);
}

function validateSpawnRequest(relPath, args, options, nativeFiles) {
  const rel = isNonEmptyString(relPath)
    ? relPath.replaceAll("\\", "/") : "";
  const target = nativeFiles.find(
    (f) => f.path.toLowerCase() === rel.toLowerCase());
  if (!target || !target.path.toLowerCase().endsWith(".exe")) {
    nativeRefused("artifact_native_not_pinned");
  }
  if (!Array.isArray(args) ||
      args.some((a) => typeof a !== "string")) {
    nativeRefused("artifact_native_spawn_invalid");
  }
  const opts = options ?? {};
  if (!isPlainObject(opts) ||
      Object.keys(opts).some(
        (k) => !["cwd", "env", "stdio"].includes(k))) {
    nativeRefused("artifact_native_spawn_invalid");
  }
  if (opts.cwd !== undefined &&
      !(isNonEmptyString(opts.cwd) &&
        (path.posix.isAbsolute(opts.cwd) ||
          path.win32.isAbsolute(opts.cwd)))) {
    nativeRefused("artifact_native_spawn_invalid");
  }
  if (opts.env !== undefined &&
      (!isPlainObject(opts.env) ||
        Object.values(opts.env).some(
          (v) => typeof v !== "string"))) {
    nativeRefused("artifact_native_spawn_invalid");
  }
  const stdio = opts.stdio ?? ["pipe", "pipe", "pipe"];
  const stdioOk = ["pipe", "ignore", "inherit"].includes(stdio) ||
    (Array.isArray(stdio) && stdio.length === 3 &&
      stdio.every((s) => ["pipe", "ignore", "inherit"].includes(s)));
  if (!stdioOk) nativeRefused("artifact_native_spawn_invalid");
  return { target, stdio, opts };
}

/**
 * Host API handed to createChildAdapter. spawnPinnedNative is
 * the only native execution path: it re-reads and re-hashes
 * every pinned native file (the .exe and its .dll closure)
 * immediately before spawning, refusing on any mismatch,
 * symlink or missing file, so a binary replaced after load —
 * or after tree verification — is never the binary that runs.
 * The residual window is hash-to-CreateProcess on a path; the
 * artifact root's ACL denying write/delete to non-operator
 * principals is a qualification precondition (ADR-0051).
 */
export function createPinnedNativeHost({ root, nativeFiles }) {
  return Object.freeze({
    async spawnPinnedNative(relPath, args = [], options = {}) {
      const { target, stdio, opts } = validateSpawnRequest(
        relPath, args, options, nativeFiles);
      for (const file of nativeFiles) {
        const abs = path.join(root, file.path);
        let bytes;
        try {
          const stat = await lstat(abs);
          if (!stat.isFile()) {
            nativeRefused("artifact_native_mismatch");
          }
          bytes = await readFile(abs);
        } catch (err) {
          if (err?.detail === "artifact_native_mismatch") throw err;
          nativeRefused("artifact_native_mismatch");
        }
        if (digestOf(bytes) !== file.sha256) {
          nativeRefused("artifact_native_mismatch");
        }
      }
      return spawn(path.join(root, target.path), [...args], {
        shell: false,
        windowsHide: true,
        stdio,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        ...(opts.env !== undefined ? { env: { ...opts.env } } : {}),
      });
    },
  });
}
