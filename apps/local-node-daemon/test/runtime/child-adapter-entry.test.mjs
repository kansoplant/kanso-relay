// Production child-adapter entry (native/child-adapter/
// adapter.mjs) through the real artifact loader, with a fake
// native helper speaking the childSpawn envelope protocol.
// Proves the shipped entry bytes pass the ADR-0051 format gate,
// the describe handshake matches, and control/stdio demux,
// resume-once, terminate and verifyExit behave. The real
// suspended/Job behaviour is Windows qualification evidence,
// never claimed from this simulation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
  expectedChildAdapterDescribe, loadQualifiedChildAdapter,
} from "../../src/runtime/child-adapter.mjs";
import { makeSupervisor, requested } from "./harness.mjs";

const sha256 = (bytes) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const entrySource = readFileSync(join(
  dirname(fileURLToPath(import.meta.url)),
  "../../native/child-adapter/adapter.mjs"));

// Fake kanso-native-helper: receipt first, then envelopes.
// `in` bytes echo back upper-cased on `out`; verifyExit only
// proves exit after terminate.
const fakeHelper = `#!/usr/bin/env node
let buffer = "";
let terminated = false;
let resumed = false;
const send = (frame) =>
  process.stdout.write(JSON.stringify(frame) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    if (frame.op === "childSpawn") {
      // Report the helper grant itself on stderr: env keys and
      // cwd this process was actually spawned with.
      process.stderr.write(JSON.stringify({
        envKeys: Object.keys(process.env).sort(),
        cwd: process.cwd(),
      }) + "\\n");
      if (frame.executable !== "C:\\\\sim\\\\codex.exe") {
        send({ ok: false, code: "invalid_request" });
        process.exit(1);
      }
      send({ ok: true, result: { pid: 4242,
        creationIdentity: "01db123456789abc",
        suspended: true, jobAssigned: true } });
    } else if (frame.k === "in") {
      const text = Buffer.from(frame.data, "base64").toString();
      send({ k: "out",
        data: Buffer.from(text.toUpperCase()).toString("base64") });
    } else if (frame.k === "resume") {
      if (resumed) {
        send({ k: "ack", id: frame.id, ok: false,
          code: "already_resumed" });
      } else {
        resumed = true;
        send({ k: "ack", id: frame.id, ok: true });
      }
    } else if (frame.k === "terminate") {
      terminated = true;
      send({ k: "exit", exitCode: 1 });
      send({ k: "ack", id: frame.id, ok: true });
    } else if (frame.k === "verifyExit") {
      send({ k: "ack", id: frame.id, ok: true,
        exited: terminated });
    }
  }
});
`;

function writeArtifact() {
  const root = mkdtempSync(join(tmpdir(), "kanso-child-entry-"));
  mkdirSync(join(root, "native"), { recursive: true });
  writeFileSync(join(root, "adapter.mjs"), entrySource);
  const exePath = join(root, "native/kanso-native-helper.exe");
  writeFileSync(exePath, fakeHelper);
  chmodSync(exePath, 0o755);
  return {
    root,
    pin: {
      path: join(root, "adapter.mjs"),
      sha256: sha256(entrySource),
      qualified: true,
      manifest: [
        { path: "adapter.mjs", sha256: sha256(entrySource) },
        { path: "native/kanso-native-helper.exe",
          sha256: sha256(fakeHelper) },
      ],
    },
  };
}

const spec = Object.freeze({
  executable: "C:\\sim\\codex.exe",
  args: Object.freeze(["app-server"]),
  cwd: "C:\\sim",
  codexHome: "C:\\sim\\home",
  env: Object.freeze({ CODEX_HOME: "C:\\sim\\home" }),
});

test("entry describe matches the required handshake", async () => {
  const { describe } = await import(
    "../../native/child-adapter/adapter.mjs");
  assert.deepEqual(describe(),
    expectedChildAdapterDescribe("win32"));
});

test("entry drives control and stdio through the loader",
  { skip: process.platform === "win32"
    ? "fake helper is a shebang script; real exe is Windows qualification"
    : false },
  async () => {
    const art = writeArtifact();
    const loaded = await loadQualifiedChildAdapter({
      artifact: art.pin, platform: "win32",
    });
    const child = await loaded.adapter.createSuspended(spec);
    assert.equal(child.pid, 4242);
    assert.equal(child.creationIdentity, "01db123456789abc");
    assert.equal(child.suspended, true);
    assert.equal(child.jobAssigned, true);
    assert.equal(child.isAlive(), true);
    // Exit is not proven while the tree runs.
    assert.equal(await child.verifyExit(), false);
    await child.resume();
    await assert.rejects(child.resume(),
      (err) => err.code === "child_control_refused");
    const echoed = new Promise((resolve) => {
      child.stdout.setEncoding("utf8");
      child.stdout.once("data", resolve);
    });
    child.stdin.write("hello\n");
    assert.equal(await echoed, "HELLO\n");
    await child.terminateTree();
    assert.equal(child.isAlive(), false);
    assert.equal(await child.verifyExit(), true);
  });

test("entry refuses a creation refusal without a child",
  { skip: process.platform === "win32"
    ? "fake helper is a shebang script; real exe is Windows qualification"
    : false },
  async () => {
    const art = writeArtifact();
    const loaded = await loadQualifiedChildAdapter({
      artifact: art.pin, platform: "win32",
    });
    await assert.rejects(
      loaded.adapter.createSuspended({
        ...spec, executable: "C:\\sim\\other.exe",
      }),
      (err) => err.detail === "invalid_request");
  });

const skipWin = process.platform === "win32"
  ? "fake helper is a shebang script; real exe is Windows qualification"
  : false;

test("helper spawn grant: narrow env, cwd pinned to artifact root",
  { skip: skipWin }, async () => {
    // Synthetic daemon credentials/auth overrides: none may
    // ride into the helper process.
    process.env.KANSO_RELAY_TOKEN = "sim-relay-token";
    process.env.KANSO_POOL_ADMIN_TOKEN = "sim-pool-token";
    process.env.CODEX_AUTH_OVERRIDE = "sim-auth-override";
    process.env.SystemRoot = "C:\\Windows";
    try {
      const art = writeArtifact();
      const loaded = await loadQualifiedChildAdapter({
        artifact: art.pin, platform: "win32",
      });
      const child = await loaded.adapter.createSuspended(spec);
      let grant = null;
      for (let i = 0; i < 50 && !grant; i++) {
        const line = child.stderrText().trim().split("\n")[0];
        try { grant = JSON.parse(line); } catch {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      assert.ok(grant, "helper reported its spawn grant");
      assert.equal(grant.cwd, art.root);
      assert.ok(grant.envKeys.includes("SystemRoot"));
      for (const key of grant.envKeys) {
        assert.ok(
          ["SystemRoot", "windir", "SystemDrive", "TEMP", "TMP"]
            .includes(key),
          `unexpected helper env key ${key}`);
      }
      await child.terminateTree();
      assert.equal(await child.verifyExit(), true);
    } finally {
      delete process.env.KANSO_RELAY_TOKEN;
      delete process.env.KANSO_POOL_ADMIN_TOKEN;
      delete process.env.CODEX_AUTH_OVERRIDE;
      delete process.env.SystemRoot;
    }
  });

// In-process fake helper whose stdin reports backpressure on
// every write (highWaterMark 1): write() === false after the
// chunk was accepted, which must never read as "not sent".
function fakeHelperProcess() {
  const helper = new EventEmitter();
  const frames = [];
  helper.stdin = new Writable({
    highWaterMark: 1,
    write(chunk, _enc, callback) {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim()) frames.push(JSON.parse(line));
      }
      callback();
    },
  });
  helper.stdout = new PassThrough();
  helper.stderr = new PassThrough();
  helper.kill = () => {};
  helper.frames = frames;
  helper.push = (frame) =>
    helper.stdout.write(`${JSON.stringify(frame)}\n`);
  return helper;
}

async function entryChild(helper) {
  const { createChildAdapter } = await import(
    "../../native/child-adapter/adapter.mjs");
  const adapter = createChildAdapter({
    platform: "win32",
    nativeArtifacts: [{ path: "native/kanso-native-helper.exe" }],
    host: { spawnPinnedNative: async () => helper },
  });
  const creating = adapter.createSuspended(spec);
  await new Promise((r) => setImmediate(r));
  helper.push({ ok: true, result: { pid: 4242,
    creationIdentity: "01db123456789abc",
    suspended: true, jobAssigned: true } });
  return creating;
}

test("backpressured control stays pending until its ack", async () => {
  const helper = fakeHelperProcess();
  const child = await entryChild(helper);
  let settled = false;
  const resuming = child.resume().then(() => { settled = true; });
  await new Promise((r) => setImmediate(r));
  const frame = helper.frames.find((f) => f.k === "resume");
  assert.ok(frame, "resume frame queued despite write() false");
  assert.equal(settled, false, "not rejected as stdin closed");
  helper.push({ k: "ack", id: frame.id, ok: true });
  await resuming;
  assert.equal(settled, true);
  // Outstanding control is bounded before queueing: fill the
  // pending map, the next control refuses without queueing.
  const floods = [];
  for (let i = 0; i < 40; i++) {
    floods.push(child.verifyExit().catch((err) => err));
  }
  await new Promise((r) => setImmediate(r));
  const queued = helper.frames.filter((f) => f.k === "verifyExit");
  assert.equal(queued.length, 32);
  helper.emit("exit", 1);
  await Promise.all(floods);
});

test("exit proof survives helper release; none synthesised",
  async () => {
    const helper = fakeHelperProcess();
    const child = await entryChild(helper);
    const verifying = child.verifyExit();
    await new Promise((r) => setImmediate(r));
    const frame = helper.frames.find((f) => f.k === "verifyExit");
    helper.push({ k: "ack", id: frame.id, ok: true, exited: true });
    assert.equal(await verifying, true);
    helper.emit("exit", 0);
    // Settlement retry after helper exit returns the recorded
    // proof instead of child_exit_unverified forever.
    assert.equal(await child.verifyExit(), true);
    await child.terminateTree();
    // Helper death before any ack exited=true proves nothing.
    const helper2 = fakeHelperProcess();
    const child2 = await entryChild(helper2);
    helper2.emit("exit", 1);
    assert.equal(await child2.verifyExit(), false);
  });

test("settlement retry succeeds after transient release failure",
  { skip: skipWin }, async () => {
    const art = writeArtifact();
    const loaded = await loadQualifiedChildAdapter({
      artifact: art.pin, platform: "win32",
    });
    let releaseCalls = 0;
    const h = makeSupervisor({
      childAdapter: loaded.adapter,
      lease: { onRelease: async () => {
        releaseCalls++;
        if (releaseCalls === 1) return { ok: false };
        return { ok: true, leaseId: "lease-1" };
      } },
    });
    await h.supervisor.launch(requested({
      executable: "C:\\sim\\codex.exe", cwd: "C:\\sim",
      codexHome: "C:\\sim\\home",
    }));
    const first = await h.supervisor.retire("done");
    assert.equal(first.ok, false);
    assert.equal(h.supervisor.record.state, "unresolved");
    // The helper was released on the first exit proof; the
    // retry must reuse that proof, not demand a new one.
    const second = await h.supervisor.retire("done");
    assert.equal(second.ok, true);
    assert.equal(h.supervisor.record.state, "closed");
    assert.equal(releaseCalls, 2);
  });
