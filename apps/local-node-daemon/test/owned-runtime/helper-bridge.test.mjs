// PR #133 finding 10: helper qualification is observed
// (digest first, then describe), never config self-assertion,
// and helper spawnSync runs in a worker thread so a slow
// helper cannot stall renewal/approval-expiry timers on the
// supervisor loop. Simulated helper executable only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { createDefaultRolloutReader }
  from "../../src/owned-runtime/adapters.mjs";
import { runHelperWorker }
  from "../../src/owned-runtime/helper-bridge.mjs";
import { expectedHelperDescribe }
  from "../../src/launcher/helper-describe.mjs";

const sha256 = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const TAIL = `sha256:${"a".repeat(64)}`;

// The simulated helper is a Node script. POSIX execs it via
// shebang through the production worker; Windows cannot exec
// a shebang script (production helper is a native .exe), so
// there the reader runs through the simulated-helper worker
// seam: same bridge, same digest/describe gates, same
// transport validation — only the spawn mechanics differ
// (`node <script>` instead of exec'ing the pinned path).
// No test is skipped on Windows; the native exe spawn itself
// remains a Gate 3 qualification item, not claimed here.
const WINDOWS = process.platform === "win32";
const readerDeps = () => (WINDOWS
  ? {
      workerFactory: () => new Worker(
        new URL("../fixtures/simulated-helper-worker.mjs",
          import.meta.url),
        { execArgv: [] }),
    }
  : {});

function writeHelper(t, { describePatch = {}, slowMs = 0 } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-helper-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "executed.marker");
  const describe = {
    ...expectedHelperDescribe(process.platform), ...describePatch,
  };
  const source = `${WINDOWS ? "" : "#!/usr/bin/env node\n"}const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(marker)}, "executed");
let input = "";
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  if (req.op === "describe") {
    console.log(JSON.stringify({ ok: true,
      result: ${JSON.stringify(describe)} }));
    return;
  }
  if (req.op === "rolloutState") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),
      0, 0, ${slowMs});
    console.log(JSON.stringify({ ok: true, result: {
      known: true, sessionId: req.threadId, eventComplete: true,
      idle: true, offset: 10, sequence: 2,
      tailHash: ${JSON.stringify(TAIL)},
    } }));
    return;
  }
  console.log(JSON.stringify({ ok: false,
    code: "native_unavailable", provenNotSubmitted: true }));
});
`;
  const path = join(dir, WINDOWS
    ? "kanso-native-helper.cjs" : "kanso-native-helper");
  fs.writeFileSync(path, source, { mode: 0o755 });
  return { dir, path, marker, digest: sha256(source) };
}

function cfgFor(helper, digest) {
  return { ownedRuntime: {
    codexHome: join(helper.dir, "home"),
    executable: "/sim/codex",
    cwd: helper.dir,
    homeIdentity: "home-1",
    helper: {
      path: helper.path, sha256: digest, qualified: true,
      rolloutPath: join(helper.dir, "rollout.jsonl"),
    },
  } };
}

const getRecord = () => ({ child: {
  pid: 4242, creationIdentity: "sim-created-1",
} });

test("finding10: digest mismatch never executes helper", async (t) => {
  const helper = writeHelper(t);
  const reader = createDefaultRolloutReader({
    cfg: cfgFor(helper, sha256("other bytes")), getRecord,
    ...readerDeps(),
  });
  assert.equal(reader.available, false);
  await assert.rejects(reader.qualify(),
    (err) => err.code === "helper_hash_mismatch");
  assert.equal(reader.available, false);
  assert.equal(reader.blocker, "helper_hash_mismatch");
  assert.equal(fs.existsSync(helper.marker), false);
  await assert.rejects(
    reader.rolloutState({ homeIdentity: "home-1",
      threadId: "thread-1" }),
    (err) => err.code === "helper_hash_mismatch");
  await reader.close();
});

test("finding10: describe mismatch rejects before claim", async (t) => {
  const helper = writeHelper(t, {
    describePatch: { nativeLinked: false },
  });
  const reader = createDefaultRolloutReader({
    cfg: cfgFor(helper, helper.digest), getRecord,
    ...readerDeps(),
  });
  await assert.rejects(reader.qualify(),
    (err) => err.code === "helper_capability_mismatch");
  assert.equal(reader.available, false);
  assert.deepEqual(reader.describe(), { code: "native_unavailable" });
  await reader.close();
});

test("finding10: observed describe qualifies; slow op off-thread", async (t) => {
  const helper = writeHelper(t, { slowMs: 400 });
  const reader = createDefaultRolloutReader({
    cfg: cfgFor(helper, helper.digest), getRecord,
    ...readerDeps(),
  });
  assert.equal(reader.available, false); // pending observation
  const describe = await reader.qualify();
  assert.equal(describe.nativeLinked, true);
  assert.equal(reader.available, true);
  assert.equal(reader.describe().revision, describe.revision);

  // Renewal + approval-expiry timers fire while the helper
  // blocks its worker for ~400ms.
  const fired = [];
  const renewal = setInterval(() => fired.push("renewal"), 50);
  const expiry = setTimeout(() => fired.push("expiry"), 120);
  try {
    const state = await reader.rolloutState({
      homeIdentity: "home-1", threadId: "thread-1",
    });
    assert.equal(state.idle, true);
    assert.equal(state.threadId, "thread-1");
  } finally {
    clearInterval(renewal);
    clearTimeout(expiry);
  }
  assert.ok(fired.includes("expiry"), fired.join(","));
  assert.ok(fired.filter((f) => f === "renewal").length >= 3,
    fired.join(","));
  await reader.close();
});

test("finding10: op deadline terminates worker, fail-closed", async (t) => {
  const helper = writeHelper(t, { slowMs: 2000 });
  const reader = createDefaultRolloutReader({
    cfg: cfgFor(helper, helper.digest), getRecord,
    opTimeoutMs: 150, ...readerDeps(),
  });
  await reader.qualify();
  const started = Date.now();
  await assert.rejects(
    reader.rolloutState({ homeIdentity: "home-1",
      threadId: "thread-1" }),
    (err) => err.code === "native_unavailable");
  assert.ok(Date.now() - started < 1500);
  // The deadline rejection is not proof of exit: the worker
  // is still blocked in the slow helper, which holds this
  // directory (cleanup here EPERM'd on Windows). close()
  // resolves only once worker+helper exit is observed, so
  // removing the fixture directory after it must succeed —
  // no blind EPERM tolerance.
  await reader.close();
  fs.rmSync(helper.dir, { recursive: true, force: true });
  assert.equal(fs.existsSync(helper.dir), false);
});

test("finding3: settled waits for exit, not terminate request", async () => {
  // Fake worker whose terminate() resolves immediately while
  // the thread (blocked in a helper spawnSync) has not
  // exited: the request must still reject at its deadline,
  // but settled must stay pending until exit is observed.
  const worker = new EventEmitter();
  let terminateCalls = 0;
  worker.postMessage = () => {};
  worker.terminate = async () => { terminateCalls += 1; return 1; };
  // The bridge unrefs its deadline timer and this fake worker
  // holds no event-loop handle, so hold a bounded test-owned
  // referenced timer until the simulated exit; without it Node
  // can drain the loop and cancel the pending test.
  const keepAlive = setTimeout(() => {}, 5000);
  const request = runHelperWorker(
    { kind: "op", op: "rolloutState" },
    { timeoutMs: 30, workerFactory: () => worker });
  let settled = false;
  void request.settled.then(() => { settled = true; });
  await assert.rejects(request,
    (err) => err.code === "native_unavailable");
  assert.equal(terminateCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false);
  worker.emit("exit", 1);
  await request.settled;
  clearTimeout(keepAlive);
  assert.equal(settled, true);
  // terminate() after exit returns the same proof, no re-call.
  await request.terminate();
  assert.equal(terminateCalls, 1);
});

test("finding10: unqualified/absent helper pin yields no reader", () => {
  assert.equal(createDefaultRolloutReader({
    cfg: { ownedRuntime: { helper: null } }, getRecord,
  }), null);
  assert.equal(createDefaultRolloutReader({
    cfg: { ownedRuntime: { helper: { qualified: false } } },
    getRecord,
  }), null);
});
