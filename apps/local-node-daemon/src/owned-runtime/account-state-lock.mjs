// Durable cross-process lock + owner liveness for account
// group state (plan v0.7 §2/§4, PR #136 slice B findings
// P1-3/P1-4). Every read-modify-publish of a group's
// registry state, and every CLI config commit, runs inside
// an exclusive lock file (O_EXCL create is the atomic
// claim) naming its exact owner {ownerId, pid,
// processStart}. A lock or reservation is only ever broken
// or reconciled on exact proof the owner process is dead:
// pid gone (ESRCH), or pid reused (process start identity
// differs). A live or unprovable owner is never displaced —
// waiters spin briefly, then refuse fail-closed. Owner
// facts are non-secret metadata; no auth material is read.
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);

/**
 * Process start identity (Linux /proc/<pid>/stat field 22),
 * distinguishing a live owner from a reused pid. Null where
 * the platform exposes no cheap exact identity (Windows
 * stays unqualified; pid existence is the evidence there).
 */
export function processStartIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm may contain spaces/parens; fields resume after ") ".
    const rest = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
    return rest[19] ?? null; // field 22 overall
  } catch { return null; }
}

/** Exact owner record for this process/instance. */
export function currentOwner(ownerId) {
  return Object.freeze({
    ownerId: ownerId ?? null,
    pid: process.pid,
    processStart: processStartIdentity(process.pid),
  });
}

/**
 * Liveness of a recorded owner: "alive" | "dead" |
 * "unknown". Only "dead" is exact proof (pid gone, or pid
 * reused by a process with a different start identity);
 * anything unprovable stays "unknown" and must not be
 * reconciled, displaced or quarantined by a second reader.
 */
export function ownerLiveness(owner) {
  if (!isPlain(owner) || !Number.isInteger(owner.pid) ||
      owner.pid <= 0) {
    return "unknown";
  }
  if (owner.pid === process.pid) return "alive";
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    if (err?.code === "ESRCH") return "dead";
    if (err?.code === "EPERM") return "alive";
    return "unknown";
  }
  if (typeof owner.processStart === "string" &&
      owner.processStart !== "") {
    const nowStart = processStartIdentity(owner.pid);
    if (nowStart !== null && nowStart !== owner.processStart) {
      return "dead"; // pid reused: the owner is gone
    }
    if (nowStart === null && process.platform === "linux") {
      return "unknown"; // /proc unreadable: no exact proof
    }
  }
  return "alive";
}

function readLockOwner(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return isPlain(parsed) ? parsed : null;
  } catch { return null; }
}

// Locks held by this process, for re-entrant critical
// sections on one thread (e.g. release -> markUnresolved).
const held = new Map(); // resolved path -> {token, count}

function tryCreate(lockPath, body, createExclusiveFile) {
  if (createExclusiveFile) {
    createExclusiveFile(lockPath, body);
    return;
  }
  const fd = fs.openSync(lockPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* leftover */ }
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Acquire one durable lock file; returns an idempotent
 * release(). Synchronous: critical sections are short
 * state publishes, never probes or child waits. A dead
 * owner's lock is broken only when its exact token is
 * unchanged. An unreadable/unknown owner (empty,
 * malformed, non-object, or no exact pid) stays fenced
 * regardless of lock age or mtime: a live owner may hold
 * the fd paused before writing its metadata, so age
 * proves nothing. Such a lock recovers only on exact
 * dead-owner liveness/ownership evidence, or by explicit
 * operator reconciliation of that exact file after
 * verifying no owner exists — never by automatic
 * age-based takeover.
 */
export function acquireStateLock(lockPath, {
  owner = currentOwner(null),
  createExclusiveFile = null,
  ensureDir = null,
  timeoutMs = 10_000,
  now = () => Date.now(),
} = {}) {
  const key = resolve(lockPath);
  const existing = held.get(key);
  if (existing) {
    existing.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      existing.count -= 1;
      if (existing.count === 0) releaseFile(key, existing.token);
    };
  }
  let parentExists = false;
  try {
    parentExists = fs.statSync(dirname(lockPath)).isDirectory();
  } catch { /* create below */ }
  if (!parentExists) {
    if (ensureDir) ensureDir(dirname(lockPath));
    else fs.mkdirSync(dirname(lockPath),
      { recursive: true, mode: 0o700 });
  }
  const token = randomUUID();
  const body = `${JSON.stringify({
    ...owner, token, acquiredAtMs: now() })}\n`;
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      tryCreate(lockPath, body, createExclusiveFile);
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    const holder = readLockOwner(lockPath);
    let holderIno = null;
    let lockGone = false;
    try { holderIno = fs.statSync(lockPath).ino; } catch (err) {
      lockGone = err?.code === "ENOENT";
    }
    if (lockGone) {
      // Vanished between the failed create and inspection:
      // exact evidence it is gone, so retry the atomic
      // create instead of fencing on a ghost.
      if (now() >= deadline) fail("account_state_lock_timeout");
      continue;
    }
    // Unknown/unreadable owner is never breakable by age;
    // only exact dead-owner proof breaks a lock.
    const breakable = holder !== null &&
      ownerLiveness(holder) === "dead";
    if (breakable) {
      // Break only the exact lock we inspected: re-read and
      // require the same token and inode.
      const again = readLockOwner(lockPath);
      let againIno = null;
      try { againIno = fs.statSync(lockPath).ino; } catch { /* gone */ }
      if ((again?.token ?? null) === (holder?.token ?? null) &&
          againIno === holderIno) {
        try { fs.unlinkSync(lockPath); } catch { /* raced */ }
        continue;
      }
    }
    if (now() >= deadline) fail("account_state_lock_timeout");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),
      0, 0, 5);
  }
  const entry = { token, count: 1 };
  held.set(key, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.count -= 1;
    if (entry.count === 0) releaseFile(key, token);
  };
}

function releaseFile(key, token) {
  held.delete(key);
  const holder = readLockOwner(key);
  if (holder?.token !== token) return; // not ours anymore
  try { fs.unlinkSync(key); } catch { /* already gone */ }
}

/**
 * Run `fn` holding every lock in `lockPaths`, acquired in
 * sorted path order (one global order, so concurrent
 * multi-group transactions cannot deadlock).
 */
export function withStateLocks(lockPaths, opts, fn) {
  const paths = [...new Set(lockPaths.map((p) => resolve(p)))]
    .sort();
  const releases = [];
  try {
    for (const path of paths) {
      releases.push(acquireStateLock(path, opts));
    }
    return fn();
  } finally {
    for (const release of releases.reverse()) release();
  }
}
