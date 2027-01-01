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
import {
  expectedChildAdapterDescribe, loadQualifiedChildAdapter,
} from "../../src/runtime/child-adapter.mjs";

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
