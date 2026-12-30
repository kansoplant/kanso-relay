// Single-instance lock per registration (ADR-0041): an exclusively
// created lock file (O_EXCL) held open for the process lifetime.
// A second process for the same registration is refused before any
// network call; it never contends for claims. This is the simple
// OS-level lock for this slice — native Windows LockFileEx, ACL and
// stale-lock recovery after a crash/power loss belong to the
// Windows durability workstream: a leftover lock file after a crash
// fails closed and an operator removes it only after confirming no
// daemon process is running. The lock file contains only pid +
// registration id (metadata, no secret, no path is ever logged).
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export class InstanceLockError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function lockFileName(cfg) {
  // Registration is the lock identity; shadow without a registration
  // falls back to the one recipient agent (still exactly one daemon).
  return `daemon-${cfg.registrationId ?? cfg.recipientAgentId}.lock`;
}

export function acquireInstanceLock(cfg, stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, lockFileName(cfg));
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (e) {
    if (e?.code === "EEXIST") throw new InstanceLockError("daemon_already_running");
    throw new InstanceLockError("daemon_lock_unavailable");
  }
  try {
    writeSync(fd, `${JSON.stringify({
      pid: process.pid,
      registrationId: cfg.registrationId ?? null,
      recipientAgentId: cfg.recipientAgentId,
      startedAt: new Date().toISOString(),
    })}\n`);
    fsyncSync(fd);
  } catch {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(path); } catch { /* fail closed below */ }
    throw new InstanceLockError("daemon_lock_unavailable");
  }
  let released = false;
  return Object.freeze({
    release() {
      if (released) return;
      released = true;
      try { closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(path); } catch { /* operator cleanup; fail closed next start */ }
    },
  });
}
