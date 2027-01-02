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
import { randomUUID } from "node:crypto";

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
  // Ownership fence for an exclusively created directory: a
  // random-token file planted inside the created object
  // before any pathname re-verification. Identity re-derived
  // through the pathname is never trusted alone — if the
  // directory is swapped for a foreign one during verify or
  // rollback, the token will not match and the foreign
  // directory is preserved untouched for reconciliation,
  // never adopted and never recursively deleted.
  const FENCE = ".kanso-exclusive-owner";
  const fencePath = (path) => join(path, FENCE);
  function plantFence(path, token) {
    if (windows) {
      createExclusiveFile(fencePath(path), token);
      return;
    }
    const fd = fs.openSync(fencePath(path), "wx", 0o600);
    try {
      fs.writeSync(fd, token);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function fenceMatches(path, token) {
    if (!token) return false;
    try {
      return fs.readFileSync(fencePath(path), "utf8")
        .trim() === token;
    } catch { return false; }
  }
  /** True only if pathname still names the fenced object. */
  function verifyExclusiveDir(path, ownership) {
    if (!ownership?.token || !ownership?.identity) return false;
    try {
      const facts = assertProtected(path, "directory");
      return facts?.identity === ownership.identity &&
        fenceMatches(path, ownership.token);
    } catch { return false; }
  }
  /**
   * Roll back an exclusively created directory: only the
   * exact fenced object, only non-recursively. A swapped or
   * non-empty directory is preserved; returns whether the
   * directory was removed.
   */
  function removeExclusiveDir(path, ownership) {
    if (!verifyExclusiveDir(path, ownership)) return false;
    try { fs.unlinkSync(fencePath(path)); }
    catch { return false; }
    try { fs.rmdirSync(path); return true; }
    catch { return false; }
  }
  /** Drop the fence once ownership is durably registered. */
  function releaseExclusiveDir(path, ownership) {
    if (!verifyExclusiveDir(path, ownership)) return false;
    try { fs.unlinkSync(fencePath(path)); return true; }
    catch { return false; }
  }

  function createExclusiveDir(path) {
    const parent = dirname(path);
    const token = randomUUID();
    if (!windows) {
      assertProtected(parent, "directory");
      fs.mkdirSync(path, { recursive: false, mode: 0o700 });
      try {
        plantFence(path, token);
        const facts = assertProtected(path, "directory");
        const ownership = { identity: facts?.identity, token };
        if (!verifyExclusiveDir(path, ownership)) {
          fail("protected_path_replaced");
        }
        return { ...facts, ownershipToken: token };
      } catch (err) {
        // Remove only if the fence proves this is still the
        // object we created; a swapped-in directory (marker
        // and all) is preserved for reconciliation.
        try {
          const facts = assertProtected(path, "directory");
          removeExclusiveDir(path,
            { identity: facts?.identity, token });
        } catch { /* preserved */ }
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
      plantFence(path, token);
      const facts = assertProtected(path, "directory");
      const parentNow = assertProtected(parent, "directory");
      if (parentFacts?.identity && parentNow?.identity &&
          parentNow.identity !== parentFacts.identity) {
        fail("protected_path_replaced");
      }
      const ownership = { identity: facts?.identity, token };
      if (!verifyExclusiveDir(path, ownership)) {
        fail("protected_path_replaced");
      }
      return { ...facts, ownershipToken: token };
    } catch (err) {
      try {
        const facts = assertProtected(path, "directory");
        removeExclusiveDir(path,
          { identity: facts?.identity, token });
      } catch { /* preserved */ }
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
    verifyExclusiveDir, removeExclusiveDir,
    releaseExclusiveDir,
    createExclusiveFile, tightenPosixTree };
}

/** POSIX fallback fence for callers without a guard. */
export function plantOwnershipFence(home) {
  const token = randomUUID();
  const fence = join(home, ".kanso-exclusive-owner");
  const fd = fs.openSync(fence, "wx", 0o600);
  try { fs.writeSync(fd, token); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  const stat = fs.lstatSync(home);
  const ownership = { token,
    identity: `${stat.dev}:${stat.ino}` };
  if (!ownershipFenceIntact(home, ownership)) {
    fail("protected_path_replaced");
  }
  return ownership;
}
export function ownershipFenceIntact(home, ownership) {
  if (!ownership?.token) return false;
  try {
    const stat = fs.lstatSync(home);
    return stat.isDirectory() && !stat.isSymbolicLink() &&
      `${stat.dev}:${stat.ino}` === ownership.identity &&
      fs.readFileSync(join(home, ".kanso-exclusive-owner"),
        "utf8").trim() === ownership.token;
  } catch { return false; }
}
