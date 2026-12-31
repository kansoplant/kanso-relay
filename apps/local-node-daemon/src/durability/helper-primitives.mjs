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
// `spawnLock(request)` returns child-like {stdin:{write,end},kill}.
// Facts are the helper's observations, strictly shape-validated,
// never synthesized. Power-loss stays not_claimed until Gate 3.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { isAbsolute } from "node:path";

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const KINDS = new Set(["file", "directory", "other", "missing"]);
const ACE_TYPES = new Set(["allow", "deny"]);
const ACE_RIGHTS = new Set(["read", "write", "read_write", "full", "none"]);
// Win32 codes classifyDurabilityError maps by errno. It checks a
// string `code` BEFORE `errno`, so for these the error must carry
// errno without a shadowing string code (33 lock_held, 32 sharing,
// 112/39 disk_full, 5 access_denied).
const CLASSIFIED_ERRNO = new Set([5, 32, 33, 39, 112]);
const WAIT_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(WAIT_CELL, 0, 0, ms);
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

const endStdin = (c) => { try { c.stdin.end(); } catch { /* gone */ } };
const killChild = (c) => { try { c.kill(); } catch { /* gone */ } };
const unlinkQuiet = (p) => { try { unlinkSync(p); } catch { /* gone */ } };

export class HelperWindowsPrimitives {
  #helperPath; #qualified; #helperSha256; #aclPolicy;
  #run; #spawnLock; #lockTimeoutMs; #releaseTimeoutMs;

  constructor({ helperPath, qualified = false, helperSha256 = null, aclPolicy,
    run = null, spawnLock = null, testInjection = false,
    lockTimeoutMs = 10_000, releaseTimeoutMs = 5_000 } = {}) {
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
        ["releaseTimeoutMs", releaseTimeoutMs]]) {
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
    this.#assertAvailable(request.op);
    const envelope = this.#run(request);
    if (!isObj(envelope) || typeof envelope.ok !== "boolean") {
      throw nativeUnavailable(`native helper ${request.op} malformed envelope`);
    }
    if (!envelope.ok) throw errorFromEnvelope(envelope);
    return envelope.result;
  }

  inspectByHandle(targetPath) {
    requirePath("path", targetPath);
    return validateFacts(this.#call({ op: "inspectByHandle", path: targetPath }));
  }

  #spawnLockChild() {
    const child = spawn(this.#helperPath, [],
      { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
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
      child = this.#spawnLock(request);
    } catch (cause) {
      const err = nativeUnavailable("native lock helper failed to spawn");
      err.cause = cause; throw err;
    }
    if (!isObj(child) || !isObj(child.stdin) ||
        typeof child.stdin.write !== "function" ||
        typeof child.stdin.end !== "function" || typeof child.kill !== "function") {
      killChild(child ?? {});
      throw nativeUnavailable("native lock helper returned no usable child");
    }
    try {
      // First stdin line is the request; the pipe then stays open:
      // EOF or a "release" line releases. Parent death closes the
      // pipe, so the helper releases and exits on its own.
      child.stdin.write(`${JSON.stringify(request)}\n`);
    } catch {
      killChild(child);
      throw nativeUnavailable("native lock helper stdin is not writable");
    }
    const deadline = Date.now() + this.#lockTimeoutMs;
    for (;;) {
      let ready = null;
      try { ready = JSON.parse(readFileSync(readyPath, "utf8")); }
      catch { /* not written yet, or observed mid-write: keep polling */ }
      if (isObj(ready) && ready.locked === true) break;
      if (isObj(ready) && ready.locked === false) {
        endStdin(child); killChild(child); unlinkQuiet(readyPath);
        // errno is authoritative here (33/32 classify via errno).
        throw errorFromEnvelope({ code: ready.code,
          detail: ready.detail ?? "lock not acquired", errno: ready.errno });
      }
      if (Date.now() >= deadline) {
        endStdin(child); killChild(child); unlinkQuiet(readyPath);
        const err = new Error("native lock helper did not report in time");
        err.code = "io_error"; err.errno = 1460; // ERROR_TIMEOUT
        throw err;
      }
      sleepSync(Math.min(10, Math.max(1, deadline - Date.now())));
    }
    // Deliberately NOT unref'd: child holds the OS lock, daemon
    // must release() before clean exit; hard death releases by EOF.
    let released = false;
    const releaseTimeoutMs = this.#releaseTimeoutMs;
    return { release() {
      if (released) return;
      released = true;
      // No gate here: releasing must proceed even if the binary
      // was replaced meanwhile.
      try { child.stdin.write("release\n"); } catch { /* gone */ }
      endStdin(child);
      const waitGone = (ms) => {
        const until = Date.now() + ms;
        while (existsSync(readyPath) && Date.now() < until) {
          sleepSync(Math.min(10, Math.max(1, until - Date.now())));
        }
        return !existsSync(readyPath);
      };
      if (waitGone(releaseTimeoutMs)) return;
      killChild(child); // OS releases LockFileEx on process death
      if (waitGone(500)) return;
      unlinkQuiet(readyPath);
      if (existsSync(readyPath)) {
        const err = new Error("native lock helper did not release");
        err.code = "io_error"; err.errno = 1460;
        throw err;
      }
    } };
  }

  openAppendWriteThrough(segmentPath) {
    requirePath("segmentPath", segmentPath);
    this.#assertAvailable("journal append");
    let closed = false;
    const requireOpen = () => {
      if (!closed) return;
      const err = new Error("append handle is closed");
      err.code = "journal_closed";
      throw err;
    };
    return {
      // Guarded same-handle append+flush inside the helper.
      writeAll: (bytes) => {
        requireOpen();
        this.#call({ op: "appendWriteThrough", path: segmentPath,
          bytesBase64: requireBytes(bytes).toString("base64"),
          ...this.#aclPolicy });
      },
      // Honest semantics: writeAll already flushed on the guarded
      // handle; this re-flushes by path in a fresh helper process
      // and cannot upgrade durability. Failure still surfaces.
      flushFileBuffers: () => {
        requireOpen();
        this.#call({ op: "flushFile", path: segmentPath });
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
      ...requirePolicy(policy, this.#aclPolicy) });
  }

  writeAnchorTmp(tmpPath, bytes, policy) {
    requirePath("tmpPath", tmpPath);
    this.#call({ op: "writeAnchorTmp", path: tmpPath,
      bytesBase64: requireBytes(bytes).toString("base64"),
      ...requirePolicy(policy, this.#aclPolicy) });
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
