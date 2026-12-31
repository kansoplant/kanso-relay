// Real child-pipe regression for the lock-holder IPC (PR #127
// second rework): acquire, then immediately execute consecutive
// mutations in one synchronous call chain, with NO event-loop
// yield between them. The previous stdin-control design queued
// the mutation write behind the initial lockHold write, whose
// completion callback could not run while the sync wait blocked
// the loop, so append+flush timed out against a healthy holder
// and killed it. The holder here is a real child process with a
// real stdin pipe; it reads the initial lockHold line from the
// pipe, then serves the file inbox beside the ready marker and
// executes mutations in its own process, like the Rust holder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { acquireLockHold } from "../../src/durability/helper-lock.mjs";

const HOLDER_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  const nl = input.indexOf("\\n");
  if (nl < 0) return;
  const request = JSON.parse(input.slice(0, nl));
  input = "";
  const ready = request.readyPath;
  const base = path.basename(ready), dir = path.dirname(ready);
  fs.writeFileSync(ready, JSON.stringify({ locked: true }));
  const tick = () => {
    if (fs.existsSync(ready + ".release")) {
      try { fs.unlinkSync(ready); } catch {}
      try { fs.unlinkSync(ready + ".release"); } catch {}
      process.exit(0);
    }
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    for (const name of names.sort()) {
      const m = name.match(new RegExp(
        "^" + base.replace(/[.*+?^$\u007b\u007d()|[\\]\\\\]/g, "\\\\$&") +
        "\\\\.req-([0-9a-f]{16})$"));
      if (!m) continue;
      const reqPath = path.join(dir, name);
      let req;
      try {
        req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
        fs.unlinkSync(reqPath);
      } catch { continue; }
      const res = ready + ".res-" + m[1];
      fs.writeFileSync(res + ".tmp-" + process.pid, JSON.stringify({
        ok: true,
        result: { op: req.op, holderPid: process.pid,
          bytes: req.bytesBase64
            ? Buffer.from(req.bytesBase64, "base64").length : 0 },
      }));
      fs.renameSync(res + ".tmp-" + process.pid, res);
    }
    setTimeout(tick, 2);
  };
  tick();
});
process.stdin.on("end", () => process.exit(0));
`;

test("real pipe: acquire then consecutive sync mutations, no yield", () => {
  const dir = mkdtempSync(join(tmpdir(), "kanso-real-pipe-"));
  let child = null;
  const lock = acquireLockHold({
    spawnLock: () => {
      child = spawn(process.execPath, ["-e", HOLDER_SCRIPT],
        { stdio: ["pipe", "ignore", "ignore"] });
      return child;
    },
    lockPath: join(dir, "writer.lock"),
    lockTimeoutMs: 5_000,
    releaseTimeoutMs: 5_000,
    mutationTimeoutMs: 5_000,
    errorFromEnvelope: (e) => new Error(e.detail ?? e.code),
    nativeUnavailable: (detail) => new Error(detail),
  });
  try {
    // Same synchronous turn as acquire: append, flush, append
    // again with a payload past pipe-buffer size. No await, no
    // setImmediate, no sleep between calls.
    const big = Buffer.alloc(1024 * 1024, 0x61).toString("base64");
    const first = lock.execute(
      { op: "appendWriteThrough", bytesBase64: big });
    const second = lock.execute({ op: "flushFile" });
    const third = lock.execute(
      { op: "appendWriteThrough", bytesBase64: "ZnJhbWU=" });
    assert.equal(first.ok, true);
    assert.equal(first.result.bytes, 1024 * 1024);
    assert.equal(second.result.op, "flushFile");
    assert.equal(third.result.bytes, 5);
    // Every mutation executed in the holder process itself.
    assert.equal(first.result.holderPid, child.pid);
    assert.equal(second.result.holderPid, child.pid);
    assert.equal(third.result.holderPid, child.pid);
    // The holder was never killed to make progress.
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    lock.release();
  }
  assert.equal(existsSync(lock.readyPath), false);
  lock.release(); // idempotent after proven exit
});
