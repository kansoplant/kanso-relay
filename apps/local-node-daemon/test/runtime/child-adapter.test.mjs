// PR #133 findings 1b + 5: production child artifact loader.
// Simulated artifact modules in a temp dir; digest pin +
// recorded qualification + whole-tree manifest + observed
// describe gate every load, and unqualified/mismatched bytes
// are never executed. The marker lives OUTSIDE the artifact
// root: only pinned files may live in the tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync, mkdirSync, writeFileSync, existsSync,
  rmSync, symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDefaultChildAdapter, describeArtifactTree,
  expectedChildAdapterDescribe,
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

function writeArtifact(describe, extraFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-child-"));
  const root = join(dir, "artifact");
  mkdirSync(join(root, "native"), { recursive: true });
  const marker = join(dir, "executed.marker");
  const path = join(root, "adapter.mjs");
  const source = artifactModule({ marker, describe });
  writeFileSync(path, source);
  const manifest = [{ path: "adapter.mjs",
    sha256: sha256(source) }];
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFileSync(join(root, rel), content);
    manifest.push({ path: rel, sha256: sha256(content) });
  }
  return { root, path, marker, digest: sha256(source),
    manifest };
}

const qualifiedPin = (art) => ({
  path: art.path, sha256: art.digest, qualified: true,
  manifest: art.manifest,
});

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
    platform: "win32", artifact: qualifiedPin(bad),
  });
  await assert.rejects(adapter.createSuspended(spec),
    (err) => err.detail === "artifact_describe_mismatch");
});

test("finding1b: qualified pinned artifact delegates suspended child", async () => {
  const good = writeArtifact(expectedChildAdapterDescribe("win32"));
  const adapter = createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(good),
  });
  const child = await adapter.createSuspended(spec);
  assert.equal(child.pid, 5150);
  assert.equal(child.suspended, true);
  assert.equal(child.jobAssigned, true);
  assert.equal(existsSync(good.marker), true);
  // Second spawn reuses the qualified adapter.
  assert.equal((await adapter.createSuspended(spec)).pid, 5150);
});

test("finding5: qualified without manifest fails closed", async () => {
  const good = writeArtifact(expectedChildAdapterDescribe("win32"));
  for (const manifest of [undefined, null, []]) {
    const adapter = createDefaultChildAdapter({
      platform: "win32",
      artifact: { path: good.path, sha256: good.digest,
        qualified: true, manifest },
    });
    await assert.rejects(adapter.createSuspended(spec),
      (err) => err.detail === "artifact_manifest_missing");
  }
  assert.equal(existsSync(good.marker), false);
});

test("finding5: tampered dependency and native file reject", async () => {
  const art = writeArtifact(expectedChildAdapterDescribe("win32"), {
    "dep.mjs": "export const value = 1;\n",
    "native/helper.node": "native-bytes-v1",
  });
  // Dependency altered after qualification: entry pin still
  // matches, the tree pin must catch it before execution.
  writeFileSync(join(art.root, "dep.mjs"),
    "export const value = 2;\n");
  const tamperedDep = createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  });
  await assert.rejects(tamperedDep.createSuspended(spec),
    (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(art.marker), false);

  writeFileSync(join(art.root, "dep.mjs"),
    "export const value = 1;\n");
  writeFileSync(join(art.root, "native/helper.node"),
    "native-bytes-v2");
  const tamperedNative = createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  });
  await assert.rejects(tamperedNative.createSuspended(spec),
    (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(art.marker), false);
});

test("finding5: extra, missing and symlinked files reject", async () => {
  const extra = writeArtifact(
    expectedChildAdapterDescribe("win32"),
    { "dep.mjs": "export const value = 1;\n" });
  writeFileSync(join(extra.root, "injected.mjs"), "evil();\n");
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(extra),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(extra.marker), false);

  const missing = writeArtifact(
    expectedChildAdapterDescribe("win32"),
    { "dep.mjs": "export const value = 1;\n" });
  rmSync(join(missing.root, "dep.mjs"));
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(missing),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");

  const linked = writeArtifact(
    expectedChildAdapterDescribe("win32"));
  symlinkSync(join(linked.root, "adapter.mjs"),
    join(linked.root, "link.mjs"));
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(linked),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(linked.marker), false);
});

test("finding5: entry must be in manifest bound to its pin", async () => {
  const art = writeArtifact(expectedChildAdapterDescribe("win32"),
    { "dep.mjs": "export const value = 1;\n" });
  const noEntry = createDefaultChildAdapter({
    platform: "win32",
    artifact: { ...qualifiedPin(art),
      manifest: art.manifest.filter(
        (e) => e.path !== "adapter.mjs") },
  });
  await assert.rejects(noEntry.createSuspended(spec),
    (err) => err.detail === "artifact_manifest_invalid");

  const wrongEntryDigest = createDefaultChildAdapter({
    platform: "win32",
    artifact: { ...qualifiedPin(art),
      manifest: art.manifest.map((e) => e.path === "adapter.mjs"
        ? { ...e, sha256: sha256("other") } : e) },
  });
  await assert.rejects(wrongEntryDigest.createSuspended(spec),
    (err) => err.detail === "artifact_manifest_invalid");
  assert.equal(existsSync(art.marker), false);
});

test("finding5: full pinned tree loads; describeArtifactTree", async () => {
  const art = writeArtifact(expectedChildAdapterDescribe("win32"), {
    "dep.mjs": "export const value = 1;\n",
    "native/helper.node": "native-bytes-v1",
  });
  assert.deepEqual(await describeArtifactTree(art.root),
    [...art.manifest].sort((a, b) =>
      a.path < b.path ? -1 : 1));
  const adapter = createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  });
  const child = await adapter.createSuspended(spec);
  assert.equal(child.pid, 5150);
  assert.equal(existsSync(art.marker), true);
});
