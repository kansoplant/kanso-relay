// PR #133 finding 1b: production child artifact loader.
// Simulated artifact modules in a temp dir; digest pin +
// recorded qualification + observed describe gate every load,
// and unqualified/mismatched bytes are never executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, existsSync }
  from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDefaultChildAdapter, expectedChildAdapterDescribe,
} from "../../src/runtime/child-adapter.mjs";

const sha256 = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

function artifactModule({ marker, describe }) {
  return `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "executed");
export function describe() { return ${JSON.stringify(describe)}; }
export function createChildAdapter() {
  return { async createSuspended(spec) {
    return {
      pid: 5150, creationIdentity: "sim-child-1",
      suspended: true, jobAssigned: true, spec,
      stdin: {}, stdout: {},
      async resume() {}, async terminateTree() {},
      async verifyExit() { return true; },
    };
  } };
}
`;
}

function writeArtifact(describe) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-child-"));
  const marker = join(dir, "executed.marker");
  const path = join(dir, "adapter.mjs");
  const source = artifactModule({ marker, describe });
  writeFileSync(path, source);
  return { path, marker, digest: sha256(source) };
}

const spec = { executable: "C:\\sim\\codex.exe", cwd: "C:\\sim" };

test("finding1b: no artifact pin stays fail-closed", async () => {
  const adapter = createDefaultChildAdapter({ platform: "win32" });
  await assert.rejects(adapter.createSuspended(spec),
    (err) => err.detail === "windows_native_adapter_not_wired");
  const posix = createDefaultChildAdapter({ platform: "linux" });
  await assert.rejects(posix.createSuspended(spec),
    (err) => err.detail === "unsupported_platform_linux");
});

test("finding1b: digest mismatch and unqualified never execute", async () => {
  const good = writeArtifact(expectedChildAdapterDescribe("win32"));
  const mismatch = createDefaultChildAdapter({
    platform: "win32",
    artifact: { path: good.path,
      sha256: sha256("different bytes"), qualified: true },
  });
  await assert.rejects(mismatch.createSuspended(spec),
    (err) => err.detail === "artifact_digest_mismatch");
  assert.equal(existsSync(good.marker), false);

  const unqualified = createDefaultChildAdapter({
    platform: "win32",
    artifact: { path: good.path, sha256: good.digest,
      qualified: false },
  });
  await assert.rejects(unqualified.createSuspended(spec),
    (err) => err.detail === "artifact_not_qualified");
  assert.equal(existsSync(good.marker), false);

  const missing = createDefaultChildAdapter({
    platform: "win32",
    artifact: { path: join(tmpdir(), "kanso-absent-artifact.mjs"),
      sha256: good.digest, qualified: true },
  });
  await assert.rejects(missing.createSuspended(spec),
    (err) => err.detail === "artifact_missing");
});

test("finding1b: describe mismatch rejected after digest gate", async () => {
  const bad = writeArtifact({
    ...expectedChildAdapterDescribe("win32"),
    capabilities: {
      createSuspended: true, jobObject: false,
      killOnClose: true, stdio: true, verifyExit: true,
    },
  });
  const adapter = createDefaultChildAdapter({
    platform: "win32",
    artifact: { path: bad.path, sha256: bad.digest,
      qualified: true },
  });
  await assert.rejects(adapter.createSuspended(spec),
    (err) => err.detail === "artifact_describe_mismatch");
});

test("finding1b: qualified pinned artifact delegates suspended child", async () => {
  const good = writeArtifact(expectedChildAdapterDescribe("win32"));
  const adapter = createDefaultChildAdapter({
    platform: "win32",
    artifact: { path: good.path, sha256: good.digest,
      qualified: true },
  });
  const child = await adapter.createSuspended(spec);
  assert.equal(child.pid, 5150);
  assert.equal(child.suspended, true);
  assert.equal(child.jobAssigned, true);
  assert.equal(existsSync(good.marker), true);
  // Second spawn reuses the qualified adapter.
  assert.equal((await adapter.createSuspended(spec)).pid, 5150);
});
