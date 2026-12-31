// Persistent lockHold lifecycle for HelperWindowsPrimitives.
//
// Ownership is a state machine, not a ready-file guess:
//   held -> lost       holder exit, transport error, ready marker
//                      gone/malformed, or pid gone. Every later
//                      mutation must refuse: ownership is unknown
//                      or the OS lock may belong to another daemon.
//   held -> releasing   release() issued, proof not yet observed.
//   releasing/lost -> released
//                      positive exit proof only (exit/close event,
//                      exit/signal code, or pid gone). An `error`
//                      event is uncertainty, never exit proof: it
//                      fences mutations but the marker is preserved
//                      and release stays unproven until genuine
//                      exit. After exit proof the stale ready
//                      marker is cleanup (a hard-killed helper
//                      cannot remove it itself), never proof.
// Mutations while held execute INSIDE the holder process (the
// LockFileEx owner), dispatched through request/response files
// beside the ready marker (a file inbox the holder polls), so a
// mutation can never outlive its lock ownership in an
// independent worker. The inbox is synchronous file I/O on
// purpose: this contract blocks the Node event loop while
// waiting, so an async child-stdin write queued behind the
// initial lockHold write could never flush (its completion
// callback needs the loop) and consecutive append/flush would
// time out against a healthy holder. Stdin carries only the
// initial request; EOF still signals parent death. Holder death
// mid-mutation yields no response and refuses `lock_lost`.
// Uncertain release throws and stays fenced/retryable.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync,
  writeFileSync } from "node:fs";

const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(WAIT_CELL, 0, 0, ms);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const unlinkQuiet = (p) => { try { unlinkSync(p); } catch { /* gone */ } };
const endStdin = (c) => { try { c.stdin.end(); } catch { /* gone */ } };

export function lockLostError(detail) {
  const err = new Error(detail);
  err.code = "lock_lost";
  err.provenNotSubmitted = false;
  return err;
}

function pidGone(child) {
  if (!Number.isInteger(child.pid) || child.pid <= 0) return false;
  try { process.kill(child.pid, 0); }
  catch (e) { return e.code === "ESRCH"; }
  // POSIX: an exited child stays a zombie until the parent reaps
  // it, which needs the event loop this sync wait blocks. A
  // zombie is positive exit proof, not a living holder.
  try {
    const stat = readFileSync(`/proc/${child.pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch { return false; } // no /proc (Windows): kill(0) decides
}

export class LockHold {
  constructor(child, readyPath, releaseTimeoutMs, mutationTimeoutMs = 30_000) {
    this.child = child;
    this.readyPath = readyPath;
    this.releaseTimeoutMs = releaseTimeoutMs;
    this.mutationTimeoutMs = mutationTimeoutMs;
    this.state = "held"; // held | lost | releasing | released
    this.exitObserved = false;
    this.errorObserved = false;
    this.pendingPaths = new Set();
    const onExit = () => {
      this.exitObserved = true;
      if (this.state === "held") this.state = "lost";
    };
    const onError = () => {
      // Transport/spawn/kill failure: ownership unknown, fence
      // mutations, but this is NOT evidence the process died.
      this.errorObserved = true;
      if (this.state === "held") this.state = "lost";
    };
    if (typeof child.on === "function") {
      child.on("exit", onExit);
      child.on("close", onExit);
      child.on("error", onError);
    }
    if (typeof child.stdin.on === "function") {
      child.stdin.on("error", onError);
    }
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

  #waitExit(ms) {
    const until = Date.now() + ms;
    while (!this.exitProven() && Date.now() < until) {
      sleepSync(Math.min(10, Math.max(1, until - Date.now())));
    }
    return this.exitProven();
  }

  #settleReleased() {
    unlinkQuiet(this.readyPath); // stale-marker cleanup after proof
    unlinkQuiet(`${this.readyPath}.release`);
    for (const p of this.pendingPaths) unlinkQuiet(p);
    this.pendingPaths.clear();
    this.state = "released";
  }

  /**
   * Execute a mutating op in the holder process itself. The
   * request is published atomically (temp sibling + rename) into
   * the holder's file inbox beside the ready marker; the holder
   * polls the inbox, consumes the request, executes in-process
   * and renames the response envelope into place. Every step is
   * synchronous file I/O, so it progresses while this caller
   * blocks the event loop — unlike async stdin writes. No
   * response + proven exit means the mutation died with its
   * lock owner: refuse.
   */
  execute(request) {
    this.assertHeld();
    const id = randomBytes(8).toString("hex");
    const requestPath = `${this.readyPath}.req-${id}`;
    const responsePath = `${this.readyPath}.res-${id}`;
    const stagingPath = `${this.readyPath}.tmp-${id}`;
    // The holder consumes the request by renaming it to this
    // claimed sibling before dispatch; track it so a leftover
    // (holder delete failed) is cleaned when this call settles.
    const claimedPath = `${requestPath}.claimed`;
    this.pendingPaths.add(requestPath);
    this.pendingPaths.add(responsePath);
    this.pendingPaths.add(stagingPath);
    this.pendingPaths.add(claimedPath);
    try {
      writeFileSync(stagingPath, JSON.stringify(request),
        { flag: "wx", mode: 0o600 });
      renameSync(stagingPath, requestPath); // atomic publish
    } catch (cause) {
      unlinkQuiet(stagingPath);
      const err = lockLostError("lock mutation request file unwritable");
      err.cause = cause;
      throw err;
    }
    this.pendingPaths.delete(stagingPath);
    const deadline = Date.now() + this.mutationTimeoutMs;
    for (;;) {
      let envelope = null;
      try { envelope = JSON.parse(readFileSync(responsePath, "utf8")); }
      catch { /* not written yet or mid-write: keep polling */ }
      if (isObj(envelope) && typeof envelope.ok === "boolean") {
        unlinkQuiet(requestPath);
        unlinkQuiet(responsePath);
        unlinkQuiet(claimedPath);
        this.pendingPaths.delete(requestPath);
        this.pendingPaths.delete(responsePath);
        this.pendingPaths.delete(claimedPath);
        // Holder may have died right after answering; the answer
        // is still the holder's own completed work. Later calls
        // fence via state/exit proof.
        if (this.exitProven() && this.state === "held") {
          this.state = "lost";
        }
        return envelope;
      }
      if (this.exitProven()) {
        if (this.state === "held") this.state = "lost";
        unlinkQuiet(requestPath);
        unlinkQuiet(responsePath);
        unlinkQuiet(claimedPath);
        this.pendingPaths.delete(requestPath);
        this.pendingPaths.delete(responsePath);
        this.pendingPaths.delete(claimedPath);
        throw lockLostError(
          "lock holder died during mutation; outcome unknown");
      }
      if (Date.now() >= deadline) {
        // Bounded failure: kill the holder so the mutation cannot
        // outlive ownership, then require exit proof to clean up.
        if (this.state === "held") this.state = "lost";
        try { this.child.kill(); } catch { /* unproven below */ }
        if (this.#waitExit(this.releaseTimeoutMs)) {
          unlinkQuiet(requestPath);
          unlinkQuiet(responsePath);
          unlinkQuiet(claimedPath);
          this.pendingPaths.delete(requestPath);
          this.pendingPaths.delete(responsePath);
          this.pendingPaths.delete(claimedPath);
        }
        throw lockLostError(
          "lock holder mutation timed out; outcome unknown");
      }
      sleepSync(Math.min(5, Math.max(1, deadline - Date.now())));
    }
  }

  release() {
    if (this.state === "released") return;
    if (this.exitProven()) {
      this.#settleReleased();
      return;
    }
    if (this.state === "lost") {
      // Uncertainty (e.g. transport error with a living holder):
      // try to end the holder, but settle only on exit proof and
      // preserve the marker while unproven.
      try { this.child.kill(); } catch { /* unproven below */ }
      if (this.#waitExit(this.releaseTimeoutMs)) {
        this.#settleReleased();
        return;
      }
      const err = new Error("lock holder state unknown; release unproven");
      err.code = "io_error"; err.errno = 1460;
      throw err;
    }
    this.state = "releasing";
    // Release via the file inbox, not stdin: a stdin write here
    // would queue behind the initial lockHold write whose
    // completion callback cannot run while we block the loop.
    // endStdin stays as the EOF fallback once the loop resumes.
    try {
      writeFileSync(`${this.readyPath}.release`, "release\n",
        { flag: "wx", mode: 0o600 });
    } catch { /* already requested or marker dir gone: EOF/kill */ }
    endStdin(this.child);
    if (!this.#waitExit(this.releaseTimeoutMs)) {
      // OS releases LockFileEx on process death — but only a
      // proven exit counts; a throwing kill proves nothing. A
      // hard-killed helper leaves its ready marker behind; that
      // stale marker is cleaned after proof, not required gone.
      try { this.child.kill(); } catch { /* unproven, handled below */ }
      if (!this.#waitExit(500)) {
        const err = new Error(
          "native lock helper release unproven; lock held for retry");
        err.code = "io_error"; err.errno = 1460; // ERROR_TIMEOUT
        throw err; // state stays releasing; ready file untouched
      }
    }
    this.#settleReleased();
  }
}

/**
 * Spawn the lockHold child and wait (bounded, sync) for its ready
 * file. `errorFromEnvelope` maps a locked:false report to an
 * Error; `nativeUnavailable` builds fail-closed errors.
 */
export function acquireLockHold({
  spawnLock, lockPath, lockTimeoutMs, releaseTimeoutMs,
  mutationTimeoutMs, errorFromEnvelope, nativeUnavailable,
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
    // The only stdin line is the request; the pipe then stays
    // open purely as the parent-death channel (EOF releases).
    // Mutations and release travel through the file inbox beside
    // the ready marker, never later stdin writes: this sync wait
    // blocks the event loop, so a queued async stdin write could
    // not flush. The first write's bytes reach the pipe buffer
    // immediately; the ready file proves the holder read them.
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
  return new LockHold(child, readyPath, releaseTimeoutMs, mutationTimeoutMs);
}
