// Protected-path / namespace-durability guard (PR #133
// findings 6/10, plan v0.5 §4/§7): one shared gate for every
// place that creates, publishes or consumes registry/config/
// journal state — provision, binding finalization, status and
// registry consumption in the owned-runtime wiring. The
// supervisor claim gate should call registryClaimable() here;
// until it does, wiring enforces the same gate before any
// claim and delivery refuses while the guard is unclaimable.
//
// Windows: ordinary mkdir/mode/rename proves nothing, and
// creating first then tightening the ACL leaves an
// unprotected race window. New files/directories on the
// claimable path (registry dir/revisions, lock, recovery
// slot, provision/finalize dirs, lifecycle journal dir)
// appear only through ensureProtectedDir/createExclusiveFile
// (protected-create.mjs — atomic CREATE_NEW + protected
// DACL) or the guard fails closed. Claimability requires the
// qualified native handle inspector + ACL policy (journal
// guardPath over handle facts: reparse, hardlink, ADS,
// protected DACL, exact owner) AND a durability binding
// reporting a qualified namespace; a linked-but-unqualified
// binding may publish/create through its protected mechanics
// but claimable stays false (windows_durability_unqualified)
// until Gate 3. Without inspector/ACL/binding at all, every
// Windows check fails closed
// (windows_protected_path_unavailable).
//
// POSIX: lstat without following links, owner-only mode,
// single-link files, fsync of file and parent on publish;
// publication refuses symlink/reparse/hardlink aliases and
// consumption re-verifies before trusting digests.
import fs from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { createProtectedCreation } from "./protected-create.mjs";

const require = createRequire(import.meta.url);

function fail(code) { const e = new Error(code); e.code = code; throw e; }
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

let cachedPlatformPkg = null;
function platformPkg() {
  if (!cachedPlatformPkg) {
    cachedPlatformPkg = require(
      "../../../../packages/local-daemon/dist/platform.js");
  }
  return cachedPlatformPkg;
}

// Windows final-path aliases: the native inspector may report
// the same file as \\?\C:\..., \\?\UNC\server\share\... or with
// different case/separators. Normalize those spellings of the
// SAME path; a genuinely different final path still refuses.
const normalizeWin = (p) => String(p)
  .replace(/\//g, "\\")
  .replace(/^\\\\\?\\UNC\\/i, "\\\\")
  .replace(/^\\\\\?\\/, "")
  .replace(/\\+$/, "")
  .toLowerCase();

/**
 * Build the guard. `platform` is "win32" or a POSIX platform
 * name. On win32, `inspector` (native handle inspector with
 * inspect(path) -> facts), `aclPolicy` ({ownerSid, allowSystem})
 * and `durability` (binding with capabilities() and a protected
 * publish mechanic) are the qualified binding; any missing
 * piece keeps the guard unclaimable and every assert throws.
 * `guardPathImpl` is a test seam for the journal package policy.
 */
export function createPathGuard({
  platform = process.platform,
  inspector = null,
  aclPolicy = null,
  durability = null,
  guardPathImpl = null,
} = {}) {
  const windows = platform === "win32";
  const capabilities = (() => {
    try { return durability?.capabilities?.() ?? null; }
    catch { return null; }
  })();
  const nativeLinked = capabilities?.nativeAvailable === true &&
    capabilities?.handleBasedInspector === true;
  const namespaceQualified =
    capabilities?.namespacePersistence === "qualified";
  // Claimable = every protection fact can actually be proven.
  // POSIX proves it locally; Windows needs the full qualified
  // binding, not merely a linked one.
  const claimable = windows
    ? Boolean(inspector && aclPolicy && durability &&
        nativeLinked && namespaceQualified)
    : true;
  const unavailableCode = !windows
    ? null
    : !inspector || !aclPolicy || !durability || !nativeLinked
      ? "windows_protected_path_unavailable"
      : !namespaceQualified
        ? "windows_durability_unqualified"
        : null;

  function assertWindowsReady() {
    if (!inspector || !aclPolicy) {
      fail("windows_protected_path_unavailable");
    }
  }

  function inspectFacts(path) {
    assertWindowsReady();
    let facts;
    try { facts = inspector.inspect(path); }
    catch (err) {
      fail(err?.code ?? "windows_protected_path_unavailable");
    }
    if (!isPlain(facts)) fail("windows_protected_path_unavailable");
    // A replaced/reparse ancestor resolves the final path
    // elsewhere; the commit pointer must name exactly itself.
    if (facts.finalPath != null &&
        normalizeWin(facts.finalPath) !== normalizeWin(path)) {
      fail("protected_path_replaced");
    }
    if (Array.isArray(facts.alternateDataStreams) &&
        facts.alternateDataStreams.length > 0) {
      fail("alternate_data_stream");
    }
    return facts;
  }

  function assertProtected(path, kind) {
    if (kind !== "file" && kind !== "directory") {
      fail("protected_path_kind_invalid");
    }
    if (windows) {
      const facts = inspectFacts(path);
      const guardPath = guardPathImpl ?? platformPkg().guardPath;
      // Journal-package policy over the same handle facts:
      // reparse/hardlink/kind + protected DACL + exact owner.
      guardPath({ inspect: () => facts }, path, kind, {
        platform: "windows", aclPolicy,
      });
      return facts;
    }
    let stat;
    try { stat = fs.lstatSync(path); }
    catch { fail("path_missing"); }
    if (stat.isSymbolicLink()) fail("reparse_point");
    if (kind === "file" && !stat.isFile()) fail("path_kind_mismatch");
    if (kind === "directory" && !stat.isDirectory()) {
      fail("path_kind_mismatch");
    }
    if (kind === "file" && stat.nlink !== 1) fail("hardlink_count");
    if ((stat.mode & 0o077) !== 0) fail("mode_too_broad");
    return {
      exists: true, kind, isReparse: false, hardLinkCount: stat.nlink,
      identity: `${stat.dev}:${stat.ino}`, mode: stat.mode & 0o7777,
    };
  }

  /** Verify a set of {path, kind} entries; returns facts by path. */
  function assertTree(entries) {
    const facts = new Map();
    for (const entry of entries ?? []) {
      facts.set(entry.path, assertProtected(entry.path, entry.kind));
    }
    return facts;
  }

  function publishPosix(path, contents) {
    const parent = dirname(path);
    assertProtected(parent, "directory");
    if (fs.existsSync(path)) {
      // Replacing is allowed only over a plain single-link
      // owner-only file; a symlink/hardlink target refuses so
      // publication can never write through an alias.
      assertProtected(path, "file");
    }
    const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, contents);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path);
    const dirFd = fs.openSync(parent, "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    assertProtected(path, "file");
  }

  function publishWindows(path, contents) {
    assertWindowsReady();
    if (!durability) fail("windows_protected_path_unavailable");
    const parent = dirname(path);
    const parentFacts = assertProtected(parent, "directory");
    const bytes = Buffer.isBuffer(contents)
      ? contents : Buffer.from(String(contents), "utf8");
    if (typeof durability.publishProtectedFile === "function") {
      durability.publishProtectedFile(path, bytes, aclPolicy);
    } else if (typeof durability.publishAnchor === "function") {
      // The binding's protected publication mechanic (protected
      // tmp + flush + MoveFileEx replace + read-back verify,
      // parent identity pinned). Namespace persistence stays
      // unclaimed in its result; claimable above already
      // reflects that, publication alone never upgrades it.
      durability.publishAnchor(path, bytes, parentFacts.identity);
    } else {
      fail("windows_protected_path_unavailable");
    }
    assertProtected(path, "file");
  }

  /**
   * Durably publish one file through the protected boundary.
   * Throws coded errors; on Windows without the qualified
   * binding this refuses instead of falling back to plain
   * write/rename.
   */
  function publishFile(path, contents) {
    if (windows) publishWindows(path, contents);
    else publishPosix(path, contents);
  }

  // Atomic protected creation boundary (finding 6): the only
  // way a new file/directory may appear on the Windows
  // claimable path. The binding's provisionProtectedPath is
  // CREATE_NEW with the protected owner-only DACL set in
  // SECURITY_ATTRIBUTES at creation, then handle-verified —
  // never mkdir/write first and tighten the ACL afterwards,
  // which would leave an unprotected race window. A binding
  // without that mechanic (or no binding) fails closed here;
  // callers must not fall back to plain fs creation.
  const canCreateProtected = !windows || Boolean(
    inspector && aclPolicy && durability &&
    (typeof durability.provisionProtectedPath === "function" ||
      typeof durability.createProtected === "function"));

  function createProtectedNative(path, kind) {
    assertWindowsReady();
    if (!canCreateProtected) {
      fail("windows_protected_path_unavailable");
    }
    try {
      if (typeof durability.provisionProtectedPath === "function") {
        durability.provisionProtectedPath(path, kind, aclPolicy);
      } else {
        durability.createProtected(path, kind, aclPolicy);
      }
    } catch (err) {
      // CREATE_NEW on an existing path: normalize the Win32
      // exists codes (80 ERROR_FILE_EXISTS, 183
      // ERROR_ALREADY_EXISTS) to EEXIST so exclusive-create
      // callers (registry lock/recovery slot) can treat it as
      // the atomic-claim loss it is, on every platform.
      const errno = Math.abs(err?.errno ?? 0);
      if (err?.code === "EEXIST" || errno === 80 || errno === 183) {
        const e = new Error("EEXIST"); e.code = "EEXIST"; throw e;
      }
      throw err;
    }
  }

  const { ensureProtectedDir, createExclusiveDir,
    verifyExclusiveDir, removeExclusiveDir,
    releaseExclusiveDir,
    createExclusiveFile,
    tightenPosixTree } =
    createProtectedCreation({
      windows, assertProtected, assertWindowsReady,
      canCreateProtected, createProtectedNative, durability,
    });

  /**
   * Durably append to an existing protected file through the
   * guarded boundary. Windows: the durability binding's
   * handle-based openAppend/appendAndFlush only (it re-guards
   * reparse/hardlink/ADS/ACL on the handle before writing);
   * a plain fs append after assertProtected would race a
   * path swap and prove nothing, so without the binding this
   * refuses. POSIX: assert, append, fsync, re-assert.
   */
  function appendFile(path, contents) {
    const bytes = Buffer.isBuffer(contents)
      ? contents : Buffer.from(String(contents), "utf8");
    assertProtected(dirname(path), "directory");
    assertProtected(path, "file");
    if (windows) {
      assertWindowsReady();
      if (!durability ||
          typeof durability.openAppend !== "function") {
        fail("windows_protected_path_unavailable");
      }
      const handle = durability.openAppend(path);
      try {
        handle.appendAndFlush(bytes);
      } finally { handle.close(); }
    } else {
      const fd = fs.openSync(path, "a", 0o600);
      try {
        fs.writeSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    assertProtected(path, "file");
  }

  /**
   * Registry consumption gate: manifest + every revision file
   * it names must pass the protected-path check before the
   * registry's digest verdict is trusted, and a missing commit
   * pointer with revision state on disk is corruption, never
   * a fresh empty registry. Returns {ok, code, revision}.
   */
  function assertRegistryConsumption({ registryDir, registry }) {
    const manifestPath = join(registryDir, "manifest.json");
    const revisionsDir = join(registryDir, "revisions");
    try {
      assertProtected(registryDir, "directory");
      if (!fs.existsSync(manifestPath)) {
        const hasRevisions = fs.existsSync(revisionsDir) &&
          fs.readdirSync(revisionsDir).length > 0;
        return hasRevisions
          ? { ok: false, code: "registry_manifest_missing_with_revisions" }
          : { ok: true, code: null, revision: 0, empty: true };
      }
      assertProtected(manifestPath, "file");
      const read = registry.read();
      if (!read.ok) return { ok: false, code: read.code };
      if (read.revision >= 1) {
        const revDir = join(revisionsDir, String(read.revision));
        assertProtected(revDir, "directory");
        for (const name of Object.keys(read.files)) {
          assertProtected(join(revDir, name), "file");
        }
      }
      return { ok: true, code: null, revision: read.revision };
    } catch (err) {
      return { ok: false, code: err?.code ?? "registry_guard_failed" };
    }
  }

  /**
   * The claimability verdict consumers must use instead of
   * registry.isClaimable alone: guard claimable + protected
   * consumption + digest-verified active record.
   */
  function registryClaimable({ registryDir, registry, launchId }) {
    if (!claimable) {
      return { claimable: false, code: unavailableCode ??
        "protected_path_unavailable" };
    }
    const consumption = assertRegistryConsumption(
      { registryDir, registry });
    if (!consumption.ok) {
      return { claimable: false, code: consumption.code };
    }
    if (!registry.isClaimable(launchId)) {
      return { claimable: false, code: "registry_not_claimable" };
    }
    return { claimable: true, code: null, revision: consumption.revision };
  }

  return Object.freeze({
    platform,
    windows,
    claimable,
    unavailableCode,
    namespaceQualified: windows ? namespaceQualified : true,
    inspector, aclPolicy, durability, canCreateProtected,
    assertProtected, assertTree, publishFile, appendFile,
    ensureProtectedDir, createExclusiveDir,
    verifyExclusiveDir, removeExclusiveDir,
    releaseExclusiveDir,
    createExclusiveFile,
    tightenPosixTree,
    assertRegistryConsumption, registryClaimable,
  });
}

/**
 * Guard for a state root from config-shaped durability facts.
 * Real Windows inspector/binding objects only ever come from
 * the production builder / injected native binding; config
 * alone (an ACL SID) never fabricates them.
 */
export function pathGuardFromDeps({ platform, deps = {}, aclPolicy = null }) {
  return createPathGuard({
    platform: platform ?? deps.platform ?? process.platform,
    inspector: deps.inspector ?? null,
    aclPolicy: deps.aclPolicy ?? aclPolicy,
    durability: deps.durabilityBinding ?? deps.durability ?? null,
    guardPathImpl: deps.guardPathImpl ?? null,
  });
}
