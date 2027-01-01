// Registry lifetime lock (PR #133 findings 4/7): single-
// supervisor ownership for the runtime registry.
//
// Exclusive-create is the atomic claim; the exact token + file
// identity are verified after creation, before every publish
// (fencing, verifyOwnership) and before unlink on release, so
// a replaced lock file is never published over or deleted.
// Crash recovery is single-winner through an exclusive-create
// recovery slot naming the exact stale token + identity: the
// lock is re-verified unchanged under the slot before it is
// renamed aside, the renamed file is verified exact (restored
// on mismatch), and only then is the new lock claimed. A
// second recoverer or a fresh acquirer fails closed while
// recovery is in progress; a slot left by a dead recoverer
// may be taken over once with the same exact-token verify.
//
// Publication boundary (finding 6): on Windows without a
// guard, lock acquisition refuses instead of plain-fs best
// effort; with a guard, the lock and the recovery slot are
// CREATED through the guard's protected exclusive-create
// boundary (atomic CREATE_NEW + DACL, contents via the
// guarded append handle) — never plain openSync("wx") first
// with verification afterwards. A guard whose binding lacks
// that creation mechanic fails closed before creating
// anything. Guard-less POSIX keeps the same exclusive-create
// mechanics locally.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";

const identityOf = (stat) => `${stat.dev}:${stat.ino}`;

export class RegistryLock {
  #dir;
  #guard;
  #windows;
  #fd = null;
  #held = false;
  #token = null;
  #identity = null;
  #recoveryToken = null;

  constructor(dir, { guard = null, windows = false } = {}) {
    this.#dir = dir;
    this.#guard = guard;
    this.#windows = windows;
  }

  get holdsLock() { return this.#held; }
  get token() { return this.#token; }
  get #lockPath() { return path.join(this.#dir, "supervisor.lock"); }
  get #slotPath() {
    return path.join(this.#dir, "supervisor.lock.recovery");
  }

  #requireBoundary() {
    if (this.#windows && !this.#guard) {
      fail("windows_protected_path_unavailable", "registry_guard");
    }
  }

  // Exclusive-create one claim file with its contents. With a
  // guard this is the protected boundary on every platform;
  // guard-less is POSIX-only (Windows refused above). Returns
  // the held fd on the plain path, null through the guard
  // (the claim is the file's existence + exact token, fenced
  // by verifyOwnership — no fd needs to stay open).
  #createExclusive(p, contents) {
    if (this.#guard) {
      this.#guard.createExclusiveFile(p, contents);
      return null;
    }
    const fd = fs.openSync(p, "wx", 0o600);
    try {
      fs.writeSync(fd, contents);
      fs.fsyncSync(fd);
    } catch (err) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
      try { fs.unlinkSync(p); } catch { /* leftover */ }
      throw err;
    }
    return fd;
  }

  #readLockFile(p) {
    let stat;
    try { stat = fs.statSync(p); } catch { return null; }
    let held = null;
    try { held = JSON.parse(fs.readFileSync(p, "utf8")); }
    catch { /* malformed: a live writer may be mid-write */ }
    return { held, identity: identityOf(stat) };
  }

  /** Single-supervisor claim; second holder fails closed. */
  acquire() {
    const slot = this.#readLockFile(this.#slotPath);
    if (slot !== null && slot.held?.token !== this.#recoveryToken) {
      fail(RuntimeCode.REGISTRY_LOCKED, "recovery_in_progress");
    }
    return this.#acquire();
  }

  #acquire() {
    if (this.#held) fail(RuntimeCode.REGISTRY_LOCKED);
    this.#requireBoundary();
    const parentFacts = this.#guard
      ? this.#guard.assertProtected(this.#dir, "directory") : null;
    const token = randomUUID();
    let fd = null;
    try {
      fd = this.#createExclusive(this.#lockPath,
        `${JSON.stringify({ pid: process.pid, token })}\n`);
    } catch (e) {
      if (e?.code === "EEXIST") fail(RuntimeCode.REGISTRY_LOCKED);
      // Boundary refusals keep their code: a Windows guard
      // without the protected-creation mechanic is
      // unavailable, not corrupt.
      if (typeof e?.code === "string" &&
          (e.code.startsWith("windows_") ||
            e.code.startsWith("protected_") ||
            e.code === "reparse_point" ||
            e.code.startsWith("acl_"))) {
        fail(e.code, "registry_lock");
      }
      fail(RuntimeCode.REGISTRY_CORRUPT);
    }
    try {
      const identity = identityOf(fs.statSync(this.#lockPath));
      if (this.#guard) {
        // Protected-boundary verification of the exact file just
        // claimed, with the parent identity pinned across it.
        const facts = this.#guard.assertProtected(this.#lockPath, "file");
        // POSIX guard identity is dev:ino, directly comparable;
        // the Windows native identity format is the binding's
        // own, so there the guard's final-path check plus the
        // exact token read-back below are the evidence.
        if (!this.#guard.windows && facts?.identity &&
            facts.identity !== identity) {
          fail(RuntimeCode.REGISTRY_LOCKED, "lock_replaced");
        }
        const parentNow =
          this.#guard.assertProtected(this.#dir, "directory");
        if (parentFacts?.identity && parentNow?.identity &&
            parentNow.identity !== parentFacts.identity) {
          fail(RuntimeCode.REGISTRY_LOCKED, "lock_parent_replaced");
        }
      }
      const back = this.#readLockFile(this.#lockPath);
      if (back?.held?.token !== token || back.identity !== identity) {
        fail(RuntimeCode.REGISTRY_LOCKED, "lock_replaced");
      }
      this.#fd = fd;
      this.#held = true;
      this.#token = token;
      this.#identity = identity;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* already closed */ }
      }
      // Unlink only the exact file we created (token match).
      const back = this.#readLockFile(this.#lockPath);
      if (back?.held?.token === token) {
        try { fs.unlinkSync(this.#lockPath); } catch { /* leftover */ }
      }
      throw err;
    }
    let released = false;
    return Object.freeze({
      token,
      release: () => {
        if (released) return;
        released = true;
        this.release();
      },
    });
  }

  /** Fencing: the lock file must still be exactly ours. */
  verifyOwnership() {
    const back = this.#readLockFile(this.#lockPath);
    if (!back || back.held?.token !== this.#token ||
        back.identity !== this.#identity) {
      fail(RuntimeCode.REGISTRY_LOCKED, "lock_lost");
    }
  }

  /** Release; only unlinks our exact token + identity file. */
  release() {
    if (!this.#held) return false;
    const fd = this.#fd;
    const token = this.#token;
    const identity = this.#identity;
    this.#fd = null;
    this.#held = false;
    this.#token = null;
    this.#identity = null;
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    const back = this.#readLockFile(this.#lockPath);
    if (back?.held?.token === token && back.identity === identity) {
      try { fs.unlinkSync(this.#lockPath); } catch { /* leftover */ }
    }
    return true;
  }

  #pidAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (e) {
      // ESRCH: no such process. EINVAL: pid out of range for
      // the platform (Windows reports dead/invalid pids this
      // way where POSIX reports ESRCH) — signal 0 itself is
      // valid, so EINVAL can only be the pid. EPERM and
      // anything else mean a live process we cannot signal.
      return e?.code !== "ESRCH" && e?.code !== "EINVAL";
    }
  }

  // Claim the recovery slot by exclusive create. A slot left
  // by a dead recoverer may be taken over once: rename it
  // aside, verify the exact token moved, restore on mismatch.
  #claimRecoverySlot(target) {
    this.#requireBoundary();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = randomUUID();
      let fd = null;
      try {
        // Same protected exclusive-create boundary as the lock
        // itself: the slot is a claim file, so on Windows it is
        // born with the protected DACL, never plain-created.
        fd = this.#createExclusive(this.#slotPath,
          `${JSON.stringify({
            pid: process.pid, token,
            targetToken: target.held.token,
            targetIdentity: target.identity,
          })}\n`);
      } catch (e) {
        if (e?.code !== "EEXIST") {
          if (typeof e?.code === "string" &&
              e.code.startsWith("windows_")) {
            fail(e.code, "recovery_slot");
          }
          fail(RuntimeCode.REGISTRY_CORRUPT, "recovery_slot");
        }
        const slot = this.#readLockFile(this.#slotPath);
        const pid = slot?.held?.pid;
        if (!Number.isInteger(pid) || pid === process.pid ||
            this.#pidAlive(pid)) {
          fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race");
        }
        const aside = `${this.#slotPath}.stale-${randomUUID()}`;
        try { fs.renameSync(this.#slotPath, aside); }
        catch { fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race"); }
        const moved = this.#readLockFile(aside);
        if (moved?.held?.token !== slot.held.token ||
            moved.identity !== slot.identity) {
          try {
            fs.linkSync(aside, this.#slotPath);
            fs.unlinkSync(aside);
          } catch { /* evidence kept aside */ }
          fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race");
        }
        try { fs.unlinkSync(aside); } catch { /* evidence kept */ }
        continue;
      }
      if (fd !== null) fs.closeSync(fd);
      if (this.#guard) {
        this.#guard.assertProtected(this.#slotPath, "file");
      }
      this.#recoveryToken = token;
      return token;
    }
    fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race");
  }

  #releaseRecoverySlot() {
    const token = this.#recoveryToken;
    this.#recoveryToken = null;
    if (!token) return;
    const slot = this.#readLockFile(this.#slotPath);
    if (slot?.held?.token === token) {
      try { fs.unlinkSync(this.#slotPath); } catch { /* leftover */ }
    }
  }

  /**
   * Explicit crash recovery. The caller attests the prior
   * owner is dead; the recorded pid must also differ from
   * this process and not be alive, so a live owner can never
   * be stolen from. `hooks` is a deterministic interleaving
   * test seam (afterRecoverySlot / beforeStaleRename /
   * afterStaleRename).
   */
  recover({ priorOwnerDead = false, hooks = {} } = {}) {
    if (this.holdsLock) return Object.freeze({
      token: this.#token, release: () => this.release() });
    this.#requireBoundary();
    const existing = this.#readLockFile(this.#lockPath);
    if (!existing) return this.acquire();
    const pid = existing.held?.pid;
    if (priorOwnerDead !== true || !Number.isInteger(pid) ||
        pid < 1 || pid === process.pid ||
        !isNonEmptyString(existing.held?.token)) {
      fail(RuntimeCode.REGISTRY_LOCKED, "recovery_unproven");
    }
    if (this.#pidAlive(pid)) {
      fail(RuntimeCode.REGISTRY_LOCKED, "owner_alive");
    }
    this.#claimRecoverySlot(existing);
    try {
      hooks.afterRecoverySlot?.();
      const current = this.#readLockFile(this.#lockPath);
      if (!current || current.held?.token !== existing.held.token ||
          current.identity !== existing.identity) {
        fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race");
      }
      hooks.beforeStaleRename?.();
      const stale = `${this.#lockPath}.stale-${this.#recoveryToken}`;
      try { fs.renameSync(this.#lockPath, stale); }
      catch { fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race"); }
      const moved = this.#readLockFile(stale);
      if (moved?.held?.token !== existing.held.token ||
          moved.identity !== existing.identity) {
        // We moved a replacement lock, not the verified stale
        // one: put it back if the path is still free.
        try {
          fs.linkSync(stale, this.#lockPath);
          fs.unlinkSync(stale);
        } catch { /* evidence kept aside */ }
        fail(RuntimeCode.REGISTRY_LOCKED, "recovery_race");
      }
      hooks.afterStaleRename?.();
      const lock = this.#acquire();
      try { fs.unlinkSync(stale); } catch { /* evidence kept */ }
      return lock;
    } finally {
      this.#releaseRecoverySlot();
    }
  }
}
