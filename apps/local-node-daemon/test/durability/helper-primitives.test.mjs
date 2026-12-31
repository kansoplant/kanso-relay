// HelperWindowsPrimitives tests with injected fake run/spawnLock
// (explicit testInjection): proves JS<->helper protocol mapping and
// fail-closed gating, never native Windows behaviour. The helper
// file is real bytes so digest verification is exercised, and the
// factory test uses the real WindowsDurabilityBinding from dist
// (test script builds packages/local-daemon first).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, unlinkSync,
  writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  HelperWindowsPrimitives, createHelperDurabilityBinding,
} from "../../src/durability/helper-primitives.mjs";

const require = createRequire(import.meta.url);
const { WindowsDurabilityBinding } = require(
  "../../../../packages/local-daemon/dist/durability-windows.js");

const POLICY = { ownerSid: "S-1-5-21-1000", allowSystem: false };
const digest = (d) => `sha256:${createHash("sha256").update(d).digest("hex")}`;
const ACL = { protectedDacl: true, ownerSid: POLICY.ownerSid,
  aces: [{ sid: POLICY.ownerSid, type: "allow", rights: "full" }] };
const FILE_FACTS = { exists: true, kind: "file", isReparse: false,
  reparseTag: 0, hardLinkCount: 1, identity: "vol1:file42", mode: null,
  acl: ACL, alternateDataStreams: [], finalPath: "C:\\kanso\\segment.log" };
const DIR_FACTS = { ...FILE_FACTS, kind: "directory", identity: "vol1:dir7",
  finalPath: "C:\\kanso" };
const MISSING_FACTS = { exists: false, kind: "missing", isReparse: false,
  reparseTag: 0, hardLinkCount: 0, identity: "", mode: null, acl: null,
  alternateDataStreams: [], finalPath: null };

// The fake holder is a REAL child process polling the file
// inbox beside the ready marker, like the Rust holder: a
// same-process fake answering synchronously inside stdin.write
// cannot catch IPC that stalls under the blocked event loop
// (PR #127 second rework). It answers every mutation ok, dies
// without answering when a `.die-next` flag is present, and
// honours `.release` only for the polite "locked" behaviour.
const HOLDER_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
const [ready, behavior] = process.argv.slice(1);
const base = path.basename(ready), dir = path.dirname(ready);
const started = Date.now();
const tick = () => {
  if (Date.now() - started > 5000) process.exit(0);
  if (behavior === "locked" && fs.existsSync(ready + ".release")) {
    try { fs.unlinkSync(ready); } catch {}
    try { fs.unlinkSync(ready + ".release"); } catch {}
    process.exit(0);
  }
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  for (const name of names.sort()) {
    const m = name.match(new RegExp("^" + base.replace(/[][*+?^$\u007b\u007d()|\\\\]/g, "\\$&") + "\\.req-([0-9a-f]{16})$"));
    if (!m) continue;
    const req = path.join(dir, name);
    try { fs.readFileSync(req, "utf8"); fs.unlinkSync(req); } catch { continue; }
    if (fs.existsSync(ready + ".die-next")) {
      try { fs.unlinkSync(ready + ".die-next"); } catch {}
      process.exit(1); // holder death mid-mutation: no response
    }
    const res = ready + ".res-" + m[1];
    fs.writeFileSync(res + ".tmp-" + process.pid,
      JSON.stringify({ ok: true, result: {} }));
    fs.renameSync(res + ".tmp-" + process.pid, res);
  }
  setTimeout(tick, 2);
};
tick();
`;

function fakeLockChild(request, behavior) {
  const child = { writes: [], ended: 0, kills: 0, exitCode: null,
    signalCode: null, handlers: {}, pid: null };
  child.on = (event, fn) => { (child.handlers[event] ??= []).push(fn); };
  child.emit = (event) => {
    for (const fn of child.handlers[event] ?? []) fn();
  };
  child.stdinHandlers = {};
  child.emitStdin = (event) => {
    for (const fn of child.stdinHandlers[event] ?? []) fn();
  };
  let holder = null;
  if (["locked", "stuck", "unkillable", "hardkill"].includes(behavior)) {
    holder = spawn(process.execPath,
      ["-e", HOLDER_SCRIPT, request.readyPath, behavior],
      { stdio: "ignore" });
    holder.unref();
    child.pid = holder.pid;
  }
  const stopHolder = () => { try { holder?.kill(); } catch { /* gone */ } };
  child.stdin = {
    on(event, fn) { (child.stdinHandlers[event] ??= []).push(fn); },
    write(s) { child.writes.push(s); return true; },
    end() {
      child.ended += 1;
      if (behavior === "locked") {
        // Helper unlocks, removes its ready file, then exits.
        try { unlinkSync(request.readyPath); } catch { /* gone */ }
        child.exitCode = 0;
        stopHolder();
      }
    },
  };
  child.kill = () => {
    child.kills += 1;
    if (behavior === "unkillable") throw new Error("kill refused");
    child.signalCode = "SIGTERM"; // OS releases the lock on death
    stopHolder();
    // A hard-killed helper cannot remove its ready marker; only
    // the polite fake deletes it. "hardkill" models the real case.
    if (behavior !== "hardkill") {
      try { unlinkSync(request.readyPath); } catch { /* gone */ }
    }
  };
  if (holder) {
    writeFileSync(request.readyPath, JSON.stringify({ locked: true }));
  } else if (behavior === "held" || behavior === "sharing") {
    writeFileSync(request.readyPath, JSON.stringify(
      { locked: false, errno: behavior === "held" ? 33 : 32 }));
  } // "silent": never reports
  return child;
}

function setup({ qualified = true, responses = {}, lockBehavior = "locked",
  helperBytes = "helper-v1", helperSha256 = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-durability-"));
  const helperPath = join(dir, "kanso-native-helper");
  writeFileSync(helperPath, helperBytes);
  const calls = []; const lockCalls = []; const children = [];
  const run = (request) => {
    calls.push(request);
    const r = responses[request.op];
    if (typeof r === "function") return r(request);
    if (r) return r;
    return { ok: true, result:
      request.op === "inspectByHandle" ? FILE_FACTS : {} };
  };
  const spawnLock = (request) => {
    lockCalls.push(request);
    const child = fakeLockChild(request, lockBehavior);
    children.push(child);
    return child;
  };
  const options = { helperPath, qualified,
    helperSha256: helperSha256 ?? (qualified ? digest(helperBytes) : null),
    aclPolicy: POLICY, testInjection: true, run, spawnLock,
    lockTimeoutMs: 200, releaseTimeoutMs: 200,
    mutationTimeoutMs: 5_000 };
  return { dir, helperPath, helperBytes, calls, lockCalls, children,
    responses, options, primitives: new HelperWindowsPrimitives(options) };
}

const throwsCode = (fn, code) =>
  assert.throws(fn, (e) => e.code === code, `expected code ${code}`);

test("unqualified: every op refuses native_unavailable, zero spawns", () => {
  const { primitives: p, calls, lockCalls } = setup({ qualified: false });
  assert.equal(p.available, false);
  for (const op of [
    () => p.inspectByHandle("C:\\kanso\\segment.log"),
    () => p.lockFileEx("C:\\kanso\\writer.lock"),
    () => p.openAppendWriteThrough("C:\\kanso\\segment.log"),
    () => p.createProtected("C:\\kanso\\state", "directory", POLICY),
    () => p.writeAnchorTmp("C:\\kanso\\a.tmp", Buffer.from("x"), POLICY),
    () => p.flushAnchorTmp("C:\\kanso\\a.tmp"),
    () => p.moveReplace("C:\\kanso\\a.tmp", "C:\\kanso\\a.json"),
    () => p.readAnchor("C:\\kanso\\a.json"),
    () => p.removeTmp("C:\\kanso\\a.tmp"),
  ]) throwsCode(op, "native_unavailable");
  assert.equal(calls.length, 0);
  assert.equal(lockCalls.length, 0);
});

test("injection must be explicit; qualified needs hash and policy", () => {
  const { helperPath } = setup();
  const base = { helperPath, aclPolicy: POLICY };
  assert.throws(() => new HelperWindowsPrimitives(
    { ...base, run: () => ({}) }), /testInjection/);
  assert.throws(() => new HelperWindowsPrimitives(
    { ...base, spawnLock: () => ({}) }), /testInjection/);
  assert.throws(() => new HelperWindowsPrimitives(
    { ...base, qualified: true }), /helperSha256/);
  assert.throws(() => new HelperWindowsPrimitives(
    { helperPath: "relative-helper", aclPolicy: POLICY }), /absolute/);
  assert.throws(() => new HelperWindowsPrimitives(
    { helperPath, aclPolicy: { ownerSid: "S-1-5-21-1" } }), /aclPolicy/);
});

test("digest mismatch and replaced binary never run; factory null", () => {
  const wrong = setup({ helperSha256: digest("other-bytes") });
  assert.equal(wrong.primitives.available, false);
  throwsCode(() => wrong.primitives.inspectByHandle("C:\\kanso\\s.log"),
    "native_unavailable");
  assert.equal(wrong.calls.length, 0);
  assert.equal(createHelperDurabilityBinding(
    { WindowsDurabilityBinding, ...wrong.options }), null);

  const replaced = setup();
  assert.equal(replaced.primitives.available, true);
  writeFileSync(replaced.helperPath, "tampered");
  throwsCode(() => replaced.primitives.lockFileEx("C:\\kanso\\w.lock"),
    "native_unavailable");
  assert.equal(replaced.primitives.available, false);
  assert.equal(replaced.lockCalls.length, 0);
});

test("inspect passthrough: exact facts and request, missing included", () => {
  const s = setup({ responses: {
    inspectByHandle: { ok: true, result: FILE_FACTS } } });
  assert.deepEqual(s.primitives.inspectByHandle("C:\\kanso\\segment.log"),
    FILE_FACTS);
  assert.deepEqual(s.calls,
    [{ op: "inspectByHandle", path: "C:\\kanso\\segment.log" }]);
  s.responses.inspectByHandle = { ok: true, result: MISSING_FACTS };
  assert.deepEqual(s.primitives.inspectByHandle("C:\\kanso\\gone.log"),
    MISSING_FACTS);
});

test("inspect malformed facts refuse inspection_unknown, never clean", () => {
  const s = setup();
  const variants = [
    null, {}, { ...FILE_FACTS, kind: "bogus" },
    { ...FILE_FACTS, exists: false },
    { ...FILE_FACTS, identity: "" },
    { ...FILE_FACTS, mode: 0o600 },
    { ...FILE_FACTS, acl: null },
    { ...FILE_FACTS, acl: { ...ACL, aces: "owner" } },
    { ...FILE_FACTS, acl: { ...ACL,
      aces: [{ sid: POLICY.ownerSid, type: "allow", rights: "all" }] } },
    { ...FILE_FACTS, alternateDataStreams: "hidden" },
    { ...FILE_FACTS, hardLinkCount: 1.5 },
    { ...FILE_FACTS, finalPath: 42 },
  ];
  for (const result of variants) {
    s.responses.inspectByHandle = { ok: true, result };
    throwsCode(() => s.primitives.inspectByHandle("C:\\kanso\\s.log"),
      "inspection_unknown");
  }
});

test("helper error mapping preserves errno/detail/provenNotSubmitted", () => {
  const s = setup({ responses: {
    appendWriteThrough: { ok: false, code: "disk_full",
      detail: "ERROR_DISK_FULL", errno: 112, provenNotSubmitted: false },
    createProtected: { ok: false, code: "acl_violation", detail: "bad dacl" },
    flushFile: { nope: true },
  } });
  const handle = s.primitives.openAppendWriteThrough("C:\\kanso\\s.log");
  assert.throws(() => handle.writeAll(Buffer.from("frame")), (e) =>
    e.errno === 112 && e.code === undefined &&
    e.detail === "ERROR_DISK_FULL" && e.provenNotSubmitted === false);
  throwsCode(() => s.primitives.createProtected(
    "C:\\kanso\\state", "directory", POLICY), "acl_violation");
  throwsCode(() => handle.flushFileBuffers(), "native_unavailable");
});

test("lock acquire/release: ready sibling, request line, idempotent", () => {
  const s = setup();
  const lockPath = join(s.dir, "writer.lock");
  const held = s.primitives.lockFileEx(lockPath);
  assert.equal(s.lockCalls.length, 1);
  const [request] = s.lockCalls;
  assert.equal(request.op, "lockHold");
  assert.equal(request.path, lockPath);
  assert.ok(request.readyPath.startsWith(`${lockPath}.lock-ready-`));
  const [child] = s.children;
  assert.deepEqual(JSON.parse(child.writes[0]), request);
  held.release();
  // Release travels via the file inbox, never a second stdin
  // write (async stdin cannot flush under the blocked loop).
  assert.equal(child.writes.length, 1);
  assert.equal(child.ended, 1);
  assert.equal(existsSync(request.readyPath), false);
  held.release();
  assert.equal(child.ended, 1);
});

test("lock held/sharing throw numeric errno 33/32, child cleaned up", () => {
  for (const [behavior, errno] of [["held", 33], ["sharing", 32]]) {
    const s = setup({ lockBehavior: behavior });
    assert.throws(
      () => s.primitives.lockFileEx(join(s.dir, "writer.lock")),
      (e) => e.errno === errno && e.code === undefined);
    assert.equal(s.children[0].kills, 1);
    assert.equal(existsSync(s.lockCalls[0].readyPath), false);
  }
});

test("lock timeout kills child; stuck release falls back to kill", () => {
  const silent = setup({ lockBehavior: "silent" });
  assert.throws(
    () => silent.primitives.lockFileEx(join(silent.dir, "writer.lock")),
    (e) => e.code === "io_error" && e.errno === 1460);
  assert.equal(silent.children[0].kills, 1);

  const stuck = setup({ lockBehavior: "stuck" });
  const held = stuck.primitives.lockFileEx(join(stuck.dir, "writer.lock"));
  held.release(); // stdin ignored: kill proves exit, cleanup after proof
  assert.equal(stuck.children[0].kills, 1);
  assert.equal(existsSync(stuck.lockCalls[0].readyPath), false);
  held.release();
  assert.equal(stuck.children[0].kills, 1);
});

test("append and anchor ops map to helper requests incl. base64", () => {
  const s = setup({ responses: {
    readAnchor: { ok: true,
      result: { bytesBase64: Buffer.from("anchor").toString("base64") } },
  } });
  const p = s.primitives;
  const handle = p.openAppendWriteThrough("C:\\kanso\\segment.log");
  handle.writeAll(Buffer.from("frame-1"));
  handle.flushFileBuffers();
  handle.close();
  handle.close();
  throwsCode(() => handle.writeAll(Buffer.from("late")), "journal_closed");
  p.createProtected("C:\\kanso\\state", "directory", POLICY);
  p.writeAnchorTmp("C:\\kanso\\a.tmp", Buffer.from("anchor"), POLICY);
  p.flushAnchorTmp("C:\\kanso\\a.tmp");
  p.moveReplace("C:\\kanso\\a.tmp", "C:\\kanso\\a.json");
  assert.deepEqual(p.readAnchor("C:\\kanso\\a.json"), Buffer.from("anchor"));
  p.removeTmp("C:\\kanso\\a.tmp");
  const b64 = (t) => Buffer.from(t).toString("base64");
  // Exact production wire shape; the Rust dispatch test parses
  // this same schema (nested guard + identity pin mandatory).
  const pinned = { guard: POLICY, expectedIdentity: FILE_FACTS.identity,
    expectedFinalPath: FILE_FACTS.finalPath };
  assert.deepEqual(s.calls, [
    { op: "inspectByHandle", path: "C:\\kanso\\segment.log" },
    { op: "appendWriteThrough", path: "C:\\kanso\\segment.log",
      bytesBase64: b64("frame-1"), ...pinned },
    { op: "flushFile", path: "C:\\kanso\\segment.log", ...pinned },
    { op: "createProtected", path: "C:\\kanso\\state",
      kind: "directory", guard: POLICY },
    { op: "writeAnchorTmp", path: "C:\\kanso\\a.tmp",
      bytesBase64: b64("anchor"), guard: POLICY },
    { op: "flushAnchorTmp", path: "C:\\kanso\\a.tmp" },
    { op: "moveReplace", tmpPath: "C:\\kanso\\a.tmp",
      finalPath: "C:\\kanso\\a.json" },
    { op: "readAnchor", path: "C:\\kanso\\a.json" },
    { op: "removeTmp", path: "C:\\kanso\\a.tmp" },
  ]);
  s.responses.readAnchor = { ok: true, result: { bytesBase64: "!!!" } };
  throwsCode(() => p.readAnchor("C:\\kanso\\a.json"), "inspection_unknown");
});

test("factory: null unqualified, real binding when qualified", () => {
  const unqualified = setup({ qualified: false });
  assert.equal(createHelperDurabilityBinding(
    { WindowsDurabilityBinding, ...unqualified.options }), null);

  const anchorBytes = Buffer.from("anchor-bytes");
  const s = setup({ responses: {
    inspectByHandle: (req) => ({ ok: true, result:
      req.path === "C:\\kanso" ? DIR_FACTS : FILE_FACTS }),
    readAnchor: { ok: true, result:
      { bytesBase64: anchorBytes.toString("base64") } },
  } });
  const binding = createHelperDurabilityBinding(
    { WindowsDurabilityBinding, ...s.options });
  assert.ok(binding instanceof WindowsDurabilityBinding);
  const caps = binding.capabilities();
  assert.equal(caps.nativeAvailable, true);
  assert.equal(caps.powerLossDurability, "not_claimed");
  assert.deepEqual(binding.inspectPath("C:\\kanso\\segment.log", "file"),
    FILE_FACTS);
  const append = binding.openAppend("C:\\kanso\\segment.log");
  append.appendAndFlush(Buffer.from("frame"));
  append.close();
  assert.deepEqual(s.calls.map((c) => c.op),
    ["inspectByHandle", "inspectByHandle", "inspectByHandle",
     "appendWriteThrough", "flushFile"]);
  const appendReq = s.calls.find((c) => c.op === "appendWriteThrough");
  assert.deepEqual(appendReq.guard, POLICY);
  assert.equal(appendReq.expectedIdentity, FILE_FACTS.identity);
  assert.equal(appendReq.expectedFinalPath, FILE_FACTS.finalPath);
  assert.equal("ownerSid" in appendReq, false);
  const published = binding.publishAnchor(
    "C:\\kanso\\a.json", anchorBytes, DIR_FACTS.identity);
  assert.equal(published.state, "published_verified");
  assert.equal(published.namespacePersistenceClaimed, false);
});

test("binding maps lock errno 33 to single_writer_lock_held", () => {
  const s = setup({ lockBehavior: "held" });
  const binding = createHelperDurabilityBinding(
    { WindowsDurabilityBinding, ...s.options });
  throwsCode(() => binding.acquireSingleWriterLock(
    join(s.dir, "writer.lock")), "single_writer_lock_held");
});

test("lock holder death fences later journal/anchor mutation", () => {
  const s = setup();
  const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  const handle = s.primitives.openAppendWriteThrough("C:\\kanso\\s.log");
  handle.writeAll(Buffer.from("frame-1"));
  // Holder dies while the daemon survives; ready marker deleted.
  const [child] = s.children;
  child.exitCode = 1;
  child.emit("exit");
  unlinkSync(s.lockCalls[0].readyPath);
  const before = s.calls.length;
  throwsCode(() => handle.writeAll(Buffer.from("frame-2")), "lock_lost");
  throwsCode(() => handle.flushFileBuffers(), "lock_lost");
  throwsCode(() => s.primitives.moveReplace(
    "C:\\kanso\\a.tmp", "C:\\kanso\\a.json"), "lock_lost");
  throwsCode(() => s.primitives.openAppendWriteThrough(
    "C:\\kanso\\s.log"), "lock_lost");
  assert.equal(s.calls.length, before); // nothing reached the helper
  assert.equal(s.primitives.available, false);
  held.release(); // exit already proven: clean, no manufactured proof
  // A fresh lock can be acquired, but the old handle stays fenced.
  const again = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  throwsCode(() => handle.writeAll(Buffer.from("frame-3")), "lock_lost");
  again.release();
});

test("release without exit proof throws, keeps marker, retryable", () => {
  const s = setup({ lockBehavior: "unkillable" });
  const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  const [child] = s.children;
  // Holder ignores stdin and kill throws: adapter must not delete
  // the ready file and call that success (PR #127 finding 4).
  assert.throws(() => held.release(),
    (e) => e.code === "io_error" && e.errno === 1460);
  assert.equal(existsSync(s.lockCalls[0].readyPath), true);
  throwsCode(() => s.primitives.moveReplace(
    "C:\\kanso\\a.tmp", "C:\\kanso\\a.json"), "lock_lost");
  child.kill = () => { // holder now dies: proof, then cleanup
    child.signalCode = "SIGTERM";
    unlinkSync(s.lockCalls[0].readyPath);
  };
  held.release();
  assert.equal(existsSync(s.lockCalls[0].readyPath), false);
  held.release(); // idempotent after proven release
});

test("append pin refuses missing/unidentifiable target", () => {
  const s = setup({ responses: {
    inspectByHandle: { ok: true, result: MISSING_FACTS } } });
  throwsCode(() => s.primitives.openAppendWriteThrough(
    "C:\\kanso\\gone.log"), "inspection_unknown");
  assert.deepEqual(s.calls.map((c) => c.op), ["inspectByHandle"]);
});

test("error events fence but never prove exit; marker preserved", () => {
  for (const emitError of [
    (c) => c.emit("error"),
    (c) => c.emitStdin("error"),
  ]) {
    const s = setup({ lockBehavior: "unkillable" });
    const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
    const [child] = s.children;
    child.pid = process.pid; // known-live holder
    emitError(child);
    // Mutation fenced as lost, but release cannot settle on an
    // error event while the holder lives and kill is refused.
    throwsCode(() => s.primitives.moveReplace(
      "C:\\kanso\\a.tmp", "C:\\kanso\\a.json"), "lock_lost");
    assert.throws(() => held.release(),
      (e) => e.code === "io_error" && e.errno === 1460);
    assert.equal(existsSync(s.lockCalls[0].readyPath), true);
    // Genuine exit proof settles and cleans the stale marker.
    child.signalCode = "SIGTERM";
    held.release();
    assert.equal(existsSync(s.lockCalls[0].readyPath), false);
  }
});

test("hard-kill release settles on exit proof, marker cleaned", () => {
  const s = setup({ lockBehavior: "hardkill" });
  const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  held.release(); // stdin ignored, kill leaves marker behind
  assert.equal(s.children[0].kills, 1);
  assert.equal(existsSync(s.lockCalls[0].readyPath), false);
  held.release(); // idempotent, no second kill
  assert.equal(s.children[0].kills, 1);
});

test("held-lock mutation runs in holder; death mid-mutation refuses", () => {
  const s = setup();
  const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  const handle = s.primitives.openAppendWriteThrough("C:\\kanso\\s.log");
  handle.writeAll(Buffer.from("frame-1"));
  handle.flushFileBuffers(); // consecutive sync mutations, no yield
  // Dispatched through the holder file inbox, not stdin and not
  // a one-shot worker: no lockMutation line, no request left.
  const [child] = s.children;
  assert.equal(child.writes.length, 1);
  assert.equal(readdirSync(s.dir).some((n) => n.includes(".req-")), false);
  // Holder dies during the next mutation: no response means
  // lock_lost, never a reported success after ownership died.
  writeFileSync(`${s.lockCalls[0].readyPath}.die-next`, "1");
  throwsCode(() => handle.writeAll(Buffer.from("frame-2")), "lock_lost");
  throwsCode(() => handle.flushFileBuffers(), "lock_lost");
  held.release(); // exit proven; stale marker cleaned
  assert.equal(existsSync(s.lockCalls[0].readyPath), false);
});

test("holder death at dispatch boundary refuses before success", () => {
  const s = setup();
  const held = s.primitives.lockFileEx(join(s.dir, "writer.lock"));
  const [child] = s.children;
  child.exitCode = 1;
  child.emit("exit");
  const before = s.calls.length;
  throwsCode(() => s.primitives.moveReplace(
    "C:\\kanso\\a.tmp", "C:\\kanso\\a.json"), "lock_lost");
  assert.equal(s.calls.length, before);
  held.release();
});
