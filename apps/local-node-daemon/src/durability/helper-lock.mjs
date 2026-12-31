// Persistent lockHold lifecycle for HelperWindowsPrimitives.
//
// Ownership is a state machine, not a ready-file guess:
//   held -> lost       holder exit/error, ready marker gone or
//                      malformed, or pid gone while daemon lives.
//                      Every later mutation must refuse: the OS
//                      lock may already belong to another daemon.
//   held -> releasing   release() issued, proof not yet observed.
//   releasing -> released  positive proof only: helper removed
//                      its ready file (after UnlockFileEx) AND
//                      holder exit is proven (exit event/code or
//                      pid gone). The adapter never deletes the
//                      ready file to manufacture that proof;
//                      cleanup unlink happens after proof only.
// Uncertain release throws and stays `releasing` (mutations
// fenced, release() retryable) — never a silent success.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";

const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(WAIT_CELL, 0, 0, ms);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unlinkQuiet = (p) => { try { unlinkSync(p); } catch { /* gone */ } };
const endStdin = (c) => { try { c.stdin.end(); } catch { /* gone */ } };

export function lockLostError(detail) {
  const err = new Error(detail);
  err.code = "lock_lost";
  return err;
}

function pidGone(child) {
  if (!Number.isInteger(child.pid) || child.pid <= 0) return false;
  try { process.kill(child.pid, 0); return false; }
  catch (e) { return e.code === "ESRCH"; }
}

export class LockHold {
  constructor(child, readyPath, releaseTimeoutMs) {
    this.child = child;
    this.readyPath = readyPath;
    this.releaseTimeoutMs = releaseTimeoutMs;
    this.state = "held"; // held | lost | releasing | released
    this.exitObserved = false;
    const onExit = () => {
      this.exitObserved = true;
      if (this.state === "held") this.state = "lost";
    };
    if (typeof child.on === "function") {
      child.on("exit", onExit);
      child.on("error", onExit);
    }
    if (typeof child.stdin.on === "function") child.stdin.on("error", onExit);
  }

  exitProven() {
    return this.exitObserved || this.child.exitCode != null ||
      this.child.signalCode != null || pidGone(this.child);
  }

  /** Fence: refuse unless ownership is still positively held. */
  assertHeld() {
    if (this.state !== "held") {
      throw lockLostError(`single-writer lock is ${this.state}; refusing mutation`);
    }
    let ready = null;
    try { ready = JSON.parse(readFileSync(this.readyPath, "utf8")); }
    catch { /* missing/malformed marker: ownership unknown */ }
    if (this.exitProven() || !isObj(ready) || ready.locked !== true) {
      this.state = "lost";
      throw lockLostError(
        "lock holder lost or ownership unknown; refusing mutation");
    }
  }

  release() {
    if (this.state === "released") return;
    if (this.state === "lost") {
      // Holder death already released the OS lock; that is proof
      // only when exit itself is proven, never assumed.
      if (!this.exitProven()) {
        const err = new Error("lock holder state unknown; release unproven");
        err.code = "io_error"; err.errno = 1460;
        throw err;
      }
      unlinkQuiet(this.readyPath); // cleanup after proof
      this.state = "released";
      return;
    }
    this.state = "releasing";
    try { this.child.stdin.write("release\n"); } catch { /* gone */ }
    endStdin(this.child);
    const proven = () => !existsSync(this.readyPath) && this.exitProven();
    const waitProof = (ms) => {
      const until = Date.now() + ms;
      while (!proven() && Date.now() < until) {
        sleepSync(Math.min(10, Math.max(1, until - Date.now())));
      }
      return proven();
    };
    if (!waitProof(this.releaseTimeoutMs)) {
      // OS releases LockFileEx on process death — but only a
      // proven exit counts; a throwing kill proves nothing.
      try { this.child.kill(); } catch { /* unproven, handled below */ }
      if (!waitProof(500)) {
        const err = new Error(
          "native lock helper release unproven; lock held for retry");
        err.code = "io_error"; err.errno = 1460; // ERROR_TIMEOUT
        throw err; // state stays releasing; ready file untouched
      }
    }
    unlinkQuiet(this.readyPath); // cleanup after proof only
    this.state = "released";
  }
}

/**
 * Spawn the lockHold child and wait (bounded, sync) for its ready
 * file. `errorFromEnvelope` maps a locked:false report to an
 * Error; `nativeUnavailable` builds fail-closed errors.
 */
export function acquireLockHold({
  spawnLock, lockPath, lockTimeoutMs, releaseTimeoutMs,
  errorFromEnvelope, nativeUnavailable,
}) {
  let readyPath = null;
  for (let i = 0; i < 5 && readyPath === null; i += 1) {
    const candidate =
      `${lockPath}.lock-ready-${process.pid}-${randomBytes(8).toString("hex")}`;
    if (!existsSync(candidate)) readyPath = candidate;
  }
  if (readyPath === null) throw nativeUnavailable("no unique lock ready path");
  const request = { op: "lockHold", path: lockPath, readyPath };
  let child;
  try {
    child = spawnLock(request);
  } catch (cause) {
    const err = nativeUnavailable("native lock helper failed to spawn");
    err.cause = cause; throw err;
  }
  if (!isObj(child) || !isObj(child.stdin) ||
      typeof child.stdin.write !== "function" ||
      typeof child.stdin.end !== "function" || typeof child.kill !== "function") {
    try { child?.kill(); } catch { /* gone */ }
    throw nativeUnavailable("native lock helper returned no usable child");
  }
  try {
    // First stdin line is the request; the pipe then stays open:
    // EOF or a "release" line releases. Parent death closes the
    // pipe, so the helper releases and exits on its own.
    child.stdin.write(`${JSON.stringify(request)}\n`);
  } catch {
    try { child.kill(); } catch { /* gone */ }
    throw nativeUnavailable("native lock helper stdin is not writable");
  }
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    let ready = null;
    try { ready = JSON.parse(readFileSync(readyPath, "utf8")); }
    catch { /* not written yet, or observed mid-write: keep polling */ }
    if (isObj(ready) && ready.locked === true) break;
    if (isObj(ready) && ready.locked === false) {
      endStdin(child);
      try { child.kill(); } catch { /* gone */ }
      unlinkQuiet(readyPath);
      // errno is authoritative here (33/32 classify via errno).
      throw errorFromEnvelope({ code: ready.code,
        detail: ready.detail ?? "lock not acquired", errno: ready.errno });
    }
    if (Date.now() >= deadline) {
      endStdin(child);
      try { child.kill(); } catch { /* gone */ }
      unlinkQuiet(readyPath);
      const err = new Error("native lock helper did not report in time");
      err.code = "io_error"; err.errno = 1460; // ERROR_TIMEOUT
      throw err;
    }
    sleepSync(Math.min(10, Math.max(1, deadline - Date.now())));
  }
  // Deliberately NOT unref'd: child holds the OS lock, daemon
  // must release() before clean exit; hard death releases by EOF.
  return new LockHold(child, readyPath, releaseTimeoutMs);
}
