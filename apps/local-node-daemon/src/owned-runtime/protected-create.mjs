// Protected creation boundary (PR #133 finding 6), split
// from path-guard.mjs (ES-21): the only way a new file or
// directory may appear on the Windows claimable path.
// ensureProtectedDir creates every missing level through the
// binding's atomic CREATE_NEW + protected DACL (never plain
// mkdir verified afterwards, never mkdir-then-tighten);
// createExclusiveFile is the registry lock / recovery-slot
// claim — exclusive create is the atomic claim, contents ride
// the guarded append handle, and a binding missing either
// mechanic fails closed BEFORE creating anything. POSIX
// keeps owner-only creation (0700/0600), symlink aliases
// refused, fsync before the claim is handed out.
import fs from "node:fs";
import { dirname, join } from "node:path";

function fail(code) { const e = new Error(code); e.code = code; throw e; }

export function createProtectedCreation({
  windows, assertProtected, assertWindowsReady,
  canCreateProtected, createProtectedNative, durability,
}) {
  /**
   * Ensure a protected directory exists, creating every
   * missing level through the protected boundary (Windows:
   * atomic CREATE_NEW + DACL per level; POSIX: 0700 at
   * creation, symlink aliases refused, never chmod-through).
   * The nearest pre-existing ancestor is not asserted — it may
   * be the state root's parent, which the caller owns
   * verifying — but every level this call creates, and the
   * target itself, must pass assertProtected. A level that
   * appears concurrently is accepted only if it verifies
   * protected; an unprotected or reparse level refuses.
   */
  function ensureProtectedDir(path) {
    if (windows) {
      const missing = [];
      let cur = path;
      while (!fs.existsSync(cur)) {
        missing.unshift(cur);
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      for (const level of missing) {
        try {
          createProtectedNative(level, "directory");
        } catch (err) {
          if (err?.code !== "EEXIST") throw err;
          // Lost the create race: the winner's directory must
          // itself be protected, else fail closed.
          assertProtected(level, "directory");
          continue;
        }
        assertProtected(level, "directory");
      }
      return assertProtected(path, "directory");
    }
    try {
      if (fs.lstatSync(path).isSymbolicLink()) fail("reparse_point");
    } catch (err) {
      if (err?.code === "reparse_point") throw err;
    }
    try {
      fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    } catch (err) {
      // Existing non-directory: surface the kind mismatch via
      // the assert below instead of a raw mkdir errno.
      if (err?.code !== "EEXIST") throw err;
    }
    try { fs.chmodSync(path, 0o700); } catch { /* asserted next */ }
    return assertProtected(path, "directory");
  }

  /**
   * Exclusively create one protected directory (account home):
   * an existing path — including one that appears at the
   * creation boundary — throws EEXIST and is never adopted,
   * unlike ensureProtectedDir. Parent identity is pinned
   * across the create; returns the verified directory facts
   * (identity included) so the caller can limit any rollback
   * to the exact object it created.
   */
  function createExclusiveDir(path) {
    const parent = dirname(path);
    if (!windows) {
      assertProtected(parent, "directory");
      fs.mkdirSync(path, { recursive: false, mode: 0o700 });
      try {
        return assertProtected(path, "directory");
      } catch (err) {
        // Just created by us and still empty: remove exactly
        // it; a non-empty dir (someone else's) is preserved.
        try { fs.rmdirSync(path); } catch { /* preserved */ }
        throw err;
      }
    }
    assertWindowsReady();
    if (!canCreateProtected) {
      fail("windows_protected_path_unavailable");
    }
    const parentFacts = assertProtected(parent, "directory");
    createProtectedNative(path, "directory");
    try {
      const facts = assertProtected(path, "directory");
      const parentNow = assertProtected(parent, "directory");
      if (parentFacts?.identity && parentNow?.identity &&
          parentNow.identity !== parentFacts.identity) {
        fail("protected_path_replaced");
      }
      return facts;
    } catch (err) {
      try { fs.rmdirSync(path); } catch { /* preserved */ }
      throw err;
    }
  }

  /**
   * Exclusively create one protected file with its initial
   * contents — the registry lock / recovery-slot claim. The
   * exclusive create is the atomic claim: an existing path
   * throws EEXIST and is never truncated or replaced. On
   * Windows the empty file is created through the protected
   * boundary first (DACL atomic at CREATE_NEW), then the
   * contents ride the binding's guarded append handle; a
   * binding missing either mechanic fails closed BEFORE
   * creating anything, so no unprotected or half-written
   * claim file is left behind. Parent identity is pinned
   * across the create. Returns the verified file facts.
   */
  function createExclusiveFile(path, contents) {
    const bytes = Buffer.isBuffer(contents)
      ? contents : Buffer.from(String(contents), "utf8");
    const parent = dirname(path);
    if (!windows) {
      assertProtected(parent, "directory");
      const fd = fs.openSync(path, "wx", 0o600);
      try {
        fs.writeSync(fd, bytes);
        fs.fsyncSync(fd);
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
        try { fs.unlinkSync(path); } catch { /* leftover */ }
        throw err;
      }
      fs.closeSync(fd);
      return assertProtected(path, "file");
    }
    assertWindowsReady();
    if (!canCreateProtected ||
        typeof durability.openAppend !== "function") {
      fail("windows_protected_path_unavailable");
    }
    const parentFacts = assertProtected(parent, "directory");
    createProtectedNative(path, "file");
    try {
      if (bytes.length > 0) {
        const handle = durability.openAppend(path);
        try { handle.appendAndFlush(bytes); }
        finally { handle.close(); }
      }
    } catch (err) {
      // Our just-created claim file never became valid; remove
      // exactly it so a retry is not blocked by a tokenless
      // leftover no recovery path could prove stale.
      try { fs.unlinkSync(path); } catch { /* leftover */ }
      throw err;
    }
    const facts = assertProtected(path, "file");
    const parentNow = assertProtected(parent, "directory");
    if (parentFacts?.identity && parentNow?.identity &&
        parentNow.identity !== parentFacts.identity) {
      fail("protected_path_replaced");
    }
    return facts;
  }
  /**
   * POSIX: tighten a state tree this daemon owns to owner-only
   * (dirs 0700, files 0600), refusing symlink aliases. The
   * registry publisher (src/runtime) still creates revision
   * directories with default modes; consumption tightens then
   * verifies until the publisher itself is protected — the
   * integration point for the registry workstream. Windows is
   * a no-op: ACLs are never tightened in place there.
   */
  function tightenPosixTree(root) {
    if (windows || !fs.existsSync(root)) return;
    const walk = (path) => {
      const stat = fs.lstatSync(path);
      if (stat.isSymbolicLink()) fail("reparse_point");
      if (stat.isDirectory()) {
        fs.chmodSync(path, 0o700);
        for (const name of fs.readdirSync(path)) walk(join(path, name));
      } else if (stat.isFile()) {
        fs.chmodSync(path, 0o600);
      }
    };
    walk(root);
  }

  return { ensureProtectedDir, createExclusiveDir,
    createExclusiveFile, tightenPosixTree };
}
