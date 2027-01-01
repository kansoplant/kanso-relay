// Production JS adapter implementing NativeWindowsPrimitives
// (packages/local-daemon/src/durability-windows.ts) over the Rust
// kanso-native-helper: one JSON request on stdin, one envelope
// {ok,result} | {ok:false,code,detail,errno,provenNotSubmitted}
// on stdout per one-shot op. The interface is synchronous, so
// one-shot ops use spawnSync; the lockHold child is awaited by
// polling its ready file with Atomics.wait (bounded).
//
// Fail-closed gate, same as codex-seam/helper-transport.mjs: only
// a qualified helper whose bytes hash to the recorded SHA-256,
// re-verified before EVERY spawn, may run. Unqualified, missing
// or replaced binary: every op throws `native_unavailable`
// before any spawn. Injection (`run`/`spawnLock`) requires
// explicit `testInjection: true`, never a production path.
// Injected `run(request)` returns the wire envelope;
// `spawnLock(request)` returns child-like {stdin:{write,end},kill};
// stdin carries only the initial lockHold line (EOF = parent
// death), mutations/release use the holder's file inbox.
// Facts are the helper's observations, strictly shape-validated,
// never synthesized. ACL policy travels only as nested `guard`;
// append handles pin identity/finalPath at open for the helper to
// re-verify per write/flush. Lock ownership/loss/release proof
// lives in helper-lock.mjs and fences all mutation on loss.
// While the lock is held, mutating ops execute inside the holder
// process itself (never an independent one-shot worker), so a
// mutation cannot outlive its LockFileEx ownership; one-shot
// spawns serve reads and pre-lock provisioning only.
// Power-loss stays not_claimed until Gate 3.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

import { minimalSpawnEnv } from "../codex-b/clean-env.mjs";
import { acquireLockHold } from "./helper-lock.mjs";

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const KINDS = new Set(["file", "directory", "other", "missing"]);
const ACE_TYPES = new Set(["allow", "deny"]);
const ACE_RIGHTS = new Set(["read", "write", "read_write", "full", "none"]);
// Win32 codes classifyDurabilityError maps by errno. It checks a
// string `code` BEFORE `errno`, so for these the error must carry
// errno without a shadowing string code (33 lock_held, 32 sharing,
// 112/39 disk_full, 5 access_denied).
const CLASSIFIED_ERRNO = new Set([5, 32, 33, 39, 112]);
// Ops that mutate journal/anchor state: fenced by lock ownership.
const MUTATING_OPS = new Set(["appendWriteThrough", "flushFile",
  "createProtected", "writeAnchorTmp", "flushAnchorTmp",
  "moveReplace", "removeTmp"]);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256 = (d) => `sha256:${createHash("sha256").update(d).digest("hex")}`;

function nativeUnavailable(detail) {
  const err = new Error(detail);
  err.code = "native_unavailable";
  return err;
}

/** Map a helper error envelope to an Error preserving code/errno. */
function errorFromEnvelope(env) {
  const detail = typeof env.detail === "string" && env.detail ? env.detail : null;
  let code = typeof env.code === "string" && env.code ? env.code : null;
  if (!code && detail && /^[a-z][a-z0-9_]*$/.test(detail)) code = detail;
  const errno = Number.isInteger(env.errno) ? env.errno : null;
  const err = new Error(detail ?? code ?? "native helper operation failed");
  if (errno !== null) err.errno = errno;
  if (detail) err.detail = detail;
  if (code && !(errno !== null && CLASSIFIED_ERRNO.has(Math.abs(errno)))) {
    err.code = code;
  } else if (!code && errno === null) err.code = "native_unavailable";
  if (typeof env.provenNotSubmitted === "boolean") {
    err.provenNotSubmitted = env.provenNotSubmitted;
  }
  return err;
}

function requirePath(name, value) {
  if (typeof value !== "string" || !value) {
    throw new TypeError(`HelperWindowsPrimitives: ${name} is required`);
  }
  return value;
}

function requirePolicy(policy, fallback) {
  const p = policy ?? fallback;
  if (!isObj(p) || typeof p.ownerSid !== "string" || !p.ownerSid ||
      typeof p.allowSystem !== "boolean") {
    throw new TypeError(
      "HelperWindowsPrimitives: aclPolicy {ownerSid, allowSystem} required");
  }
  return { ownerSid: p.ownerSid, allowSystem: p.allowSystem };
}

function requireBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) return Buffer.from(bytes);
  throw new TypeError("HelperWindowsPrimitives: bytes must be a Buffer");
}

// Strictly validate inspect facts: any shape breach throws
// `inspection_unknown`; nothing is defaulted into clean facts.
// Policy (ACL/reparse/ADS) is WindowsDurabilityBinding's job.
function validateFacts(f) {
  const bad = () => {
    const err = new Error("native helper returned malformed path facts");
    err.code = "inspection_unknown";
    if (isObj(f) && Number.isInteger(f.errno)) err.errno = f.errno;
    throw err;
  };
  if (!isObj(f) || typeof f.exists !== "boolean" || !KINDS.has(f.kind) ||
      f.exists === (f.kind === "missing") ||
      typeof f.isReparse !== "boolean" ||
      !Number.isInteger(f.reparseTag) || f.reparseTag < 0 ||
      !Number.isInteger(f.hardLinkCount) || f.hardLinkCount < 0 ||
      typeof f.identity !== "string" || (f.exists && !f.identity) ||
      f.mode !== null || !Array.isArray(f.alternateDataStreams) ||
      f.alternateDataStreams.some((s) => typeof s !== "string") ||
      !(f.finalPath === null || typeof f.finalPath === "string")) bad();
  let acl = null;
  if (f.acl !== null) {
    if (!isObj(f.acl) || typeof f.acl.protectedDacl !== "boolean" ||
        typeof f.acl.ownerSid !== "string" || !f.acl.ownerSid ||
        !Array.isArray(f.acl.aces) ||
        f.acl.aces.some((a) => !isObj(a) || typeof a.sid !== "string" ||
          !a.sid || !ACE_TYPES.has(a.type) || !ACE_RIGHTS.has(a.rights))) bad();
    acl = { protectedDacl: f.acl.protectedDacl, ownerSid: f.acl.ownerSid,
      aces: f.acl.aces.map((a) => ({ sid: a.sid, type: a.type, rights: a.rights })) };
  } else if (f.exists) bad(); // existing object, no DACL facts: unknown
  return { exists: f.exists, kind: f.kind, isReparse: f.isReparse,
    reparseTag: f.reparseTag, hardLinkCount: f.hardLinkCount,
    identity: f.identity, mode: null, acl,
    alternateDataStreams: [...f.alternateDataStreams], finalPath: f.finalPath };
}

export class HelperWindowsPrimitives {
  #helperPath; #qualified; #helperSha256; #aclPolicy;
  #run; #spawnLock; #lockTimeoutMs; #releaseTimeoutMs;
  #mutationTimeoutMs; #lock = null;

  constructor({ helperPath, qualified = false, helperSha256 = null, aclPolicy,
    run = null, spawnLock = null, testInjection = false,
    lockTimeoutMs = 10_000, releaseTimeoutMs = 5_000,
    mutationTimeoutMs = 30_000 } = {}) {
    requirePath("helperPath", helperPath);
    if (!isAbsolute(helperPath)) {
      throw new TypeError("HelperWindowsPrimitives: helperPath must be absolute");
    }
    if ((run !== null || spawnLock !== null) && testInjection !== true) {
      throw new TypeError(
        "HelperWindowsPrimitives: injected run/spawnLock requires testInjection");
    }
    for (const [name, fn] of [["run", run], ["spawnLock", spawnLock]]) {
      if (fn !== null && typeof fn !== "function") {
        throw new TypeError(`HelperWindowsPrimitives: ${name} must be a function`);
      }
    }
    if (qualified && !SHA256_DIGEST.test(helperSha256 ?? "")) {
      throw new TypeError("HelperWindowsPrimitives: qualified requires helperSha256");
    }
    for (const [name, ms] of [["lockTimeoutMs", lockTimeoutMs],
        ["releaseTimeoutMs", releaseTimeoutMs],
        ["mutationTimeoutMs", mutationTimeoutMs]]) {
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new TypeError(`HelperWindowsPrimitives: ${name} must be positive`);
      }
    }
    this.#helperPath = helperPath; this.#qualified = qualified === true;
    this.#helperSha256 = helperSha256;
    this.#aclPolicy = requirePolicy(aclPolicy, null);
    this.#run = run ?? ((request) => this.#spawn(request));
    this.#spawnLock = spawnLock ?? (() => this.#spawnLockChild());
    this.#lockTimeoutMs = lockTimeoutMs; this.#releaseTimeoutMs = releaseTimeoutMs;
    this.#mutationTimeoutMs = mutationTimeoutMs;
    this.available = this.#qualified && this.#digestMatches();
  }

  #digestMatches() {
    if (!this.#qualified || !SHA256_DIGEST.test(this.#helperSha256 ?? "")) {
      return false;
    }
    try { return sha256(readFileSync(this.#helperPath)) === this.#helperSha256; }
    catch { return false; }
  }

  /** Qualification gate before EVERY spawn, incl. the lock child. */
  #assertAvailable(operation) {
    if (!this.#qualified || !this.#digestMatches()) {
      this.available = false;
      throw nativeUnavailable(
        `native Windows helper not qualified; refusing ${operation}`);
    }
    this.available = true;
  }

  #spawn(request) {
    const result = spawnSync(this.#helperPath, [], {
      input: JSON.stringify(request), encoding: "utf8",
      // Outer guard only: helper ops are local file work; a hung
      // helper must never block the daemon lane indefinitely.
      timeout: 30_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      // Narrow spawn grant: OS start variables only, never the
      // daemon's ambient env/cwd (secrets included).
      cwd: dirname(this.#helperPath),
      env: minimalSpawnEnv(process.env),
    });
    let envelope = null;
    try {
      envelope = JSON.parse((result.stdout ?? "").trim().split("\n")
        .filter(Boolean).at(-1));
    } catch { /* handled below */ }
    if (!isObj(envelope) || typeof envelope.ok !== "boolean" ||
        (envelope.ok && (result.error || result.status !== 0))) {
      // Spawn failure, timeout, crash or garbage: a mutating op's
      // outcome is unknown to us; callers hold recorded intent.
      throw nativeUnavailable(
        `native helper ${request.op} produced no trustworthy response`);
    }
    return envelope;
  }

  #call(request) {
    // Lock-loss fence first: holder death must stop every later
    // journal/anchor mutation, whatever the binary state is.
    const lockedMutation = MUTATING_OPS.has(request.op) && this.#lock;
    if (lockedMutation) this.#assertLockHeld(this.#lock);
    this.#assertAvailable(request.op);
    // Held-lock mutations run in the holder process (atomic with
    // ownership); only reads / pre-lock ops use a one-shot worker.
    const envelope = lockedMutation
      ? this.#lock.execute(request)
      : this.#run(request);
    if (!isObj(envelope) || typeof envelope.ok !== "boolean") {
      throw nativeUnavailable(`native helper ${request.op} malformed envelope`);
    }
    if (!envelope.ok) throw errorFromEnvelope(envelope);
    return envelope.result;
  }

  #assertLockHeld(lock) {
    try { lock.assertHeld(); }
    catch (err) { this.available = false; throw err; }
  }

  inspectByHandle(targetPath) {
    requirePath("path", targetPath);
    return validateFacts(this.#call({ op: "inspectByHandle", path: targetPath }));
  }

  #spawnLockChild() {
    const child = spawn(this.#helperPath, [],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
        // Narrow spawn grant, same as the one-shot ops: the
        // long-lived holder must not carry daemon secrets either.
        cwd: dirname(this.#helperPath),
        env: minimalSpawnEnv(process.env) });
    // Sync wait blocks the event loop, so 'error'/'exit' cannot be
    // observed while waiting; listeners only prevent an unhandled
    // error later. Death before ready surfaces as bounded timeout.
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    return child;
  }

  lockFileEx(lockPath) {
    requirePath("lockPath", lockPath);
    this.#assertAvailable("single-writer lock");
    if (this.#lock && this.#lock.state !== "released") {
      const err = new Error("single-writer lock already held by this adapter");
      err.code = "lock_lost";
      throw err;
    }
    const lock = acquireLockHold({
      spawnLock: this.#spawnLock, lockPath,
      lockTimeoutMs: this.#lockTimeoutMs,
      releaseTimeoutMs: this.#releaseTimeoutMs,
      mutationTimeoutMs: this.#mutationTimeoutMs,
      errorFromEnvelope, nativeUnavailable,
    });
    this.#lock = lock;
    return { release: () => {
      lock.release(); // throws while unproven; state stays fenced
      if (this.#lock === lock) this.#lock = null;
    } };
  }

  openAppendWriteThrough(segmentPath) {
    requirePath("segmentPath", segmentPath);
    this.#assertAvailable("journal append");
    if (this.#lock) this.#assertLockHeld(this.#lock);
    // Pin identity + final path now; the helper re-verifies both
    // on the exact handle it opens for every write/flush, so a
    // replaced file or renamed parent refuses identity_swap
    // instead of redirecting this cached handle.
    const facts = this.inspectByHandle(segmentPath);
    if (!facts.exists || facts.kind !== "file" || !facts.identity ||
        !facts.finalPath) {
      const err = new Error("append target has no pinnable identity");
      err.code = "inspection_unknown";
      throw err;
    }
    const pinned = { expectedIdentity: facts.identity,
      expectedFinalPath: facts.finalPath };
    const lockAtOpen = this.#lock;
    let closed = false;
    const requireOpen = () => {
      if (closed) {
        const err = new Error("append handle is closed");
        err.code = "journal_closed";
        throw err;
      }
      // A handle opened under the lock dies with that lock, even
      // after a later lock is acquired by this same adapter.
      if (lockAtOpen && lockAtOpen.state !== "held") {
        this.#assertLockHeld(lockAtOpen);
      }
    };
    return {
      // Guarded, identity-pinned same-handle append+flush.
      writeAll: (bytes) => {
        requireOpen();
        this.#call({ op: "appendWriteThrough", path: segmentPath,
          bytesBase64: requireBytes(bytes).toString("base64"),
          guard: this.#aclPolicy, ...pinned });
      },
      // writeAll already flushed on the guarded handle; this
      // re-flushes under the same guard + identity pin and cannot
      // upgrade durability. Failure still surfaces.
      flushFileBuffers: () => {
        requireOpen();
        this.#call({ op: "flushFile", path: segmentPath,
          guard: this.#aclPolicy, ...pinned });
      },
      close: () => { closed = true; }, // no held handle; idempotent
    };
  }

  createProtected(targetPath, kind, policy) {
    requirePath("path", targetPath);
    if (kind !== "file" && kind !== "directory") {
      throw new TypeError("HelperWindowsPrimitives: kind must be file|directory");
    }
    this.#call({ op: "createProtected", path: targetPath, kind,
      guard: requirePolicy(policy, this.#aclPolicy) });
  }

  writeAnchorTmp(tmpPath, bytes, policy) {
    requirePath("tmpPath", tmpPath);
    this.#call({ op: "writeAnchorTmp", path: tmpPath,
      bytesBase64: requireBytes(bytes).toString("base64"),
      guard: requirePolicy(policy, this.#aclPolicy) });
  }

  flushAnchorTmp(tmpPath) {
    requirePath("tmpPath", tmpPath); this.#call({op: "flushAnchorTmp", path: tmpPath});
  }

  moveReplace(tmpPath, finalPath) {
    requirePath("tmpPath", tmpPath); requirePath("finalPath", finalPath);
    this.#call({ op: "moveReplace", tmpPath, finalPath });
  }

  readAnchor(finalPath) {
    requirePath("path", finalPath);
    const result = this.#call({ op: "readAnchor", path: finalPath });
    const b64 = isObj(result) ? result.bytesBase64 : null;
    if (typeof b64 !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
          .test(b64) ||
        Buffer.from(b64, "base64").toString("base64") !== b64) {
      const err = new Error("native helper returned malformed anchor bytes");
      err.code = "inspection_unknown";
      throw err;
    }
    return Buffer.from(b64, "base64");
  }

  removeTmp(tmpPath) {
    requirePath("tmpPath", tmpPath); this.#call({ op: "removeTmp", path: tmpPath });
  }
}

// Production factory: null (production stays native_unavailable)
// when unqualified or digest mismatches; otherwise a
// WindowsDurabilityBinding over the primitives. The binding class
// is injected, so no build-order dependency on dist here.
export function createHelperDurabilityBinding({
  WindowsDurabilityBinding, ...options } = {}) {
  if (options.qualified !== true) return null;
  if (typeof WindowsDurabilityBinding !== "function") {
    throw new TypeError(
      "createHelperDurabilityBinding: WindowsDurabilityBinding required");
  }
  const primitives = new HelperWindowsPrimitives(options);
  if (!primitives.available) return null;
  return new WindowsDurabilityBinding(primitives, options.aclPolicy);
}
