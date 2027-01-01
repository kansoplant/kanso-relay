// PR #133 findings 1b + 5 + execution-closure finding 3:
// production child artifact loader. Simulated artifact modules
// in a temp dir; digest pin + recorded qualification +
// whole-tree manifest + supported-format gate + observed
// describe gate every load, and unqualified/mismatched or
// out-of-closure bytes are never executed. The marker lives
// OUTSIDE the artifact root: only pinned files may live in
// the tree.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, linkSync, mkdtempSync, mkdirSync,
  readFileSync, writeFileSync, existsSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeReparseLink }
  from "../fixtures/windows-protector.mjs";
import test from "node:test";
import {
  createDefaultChildAdapter, describeArtifactTree,
  expectedChildAdapterDescribe, loadQualifiedChildAdapter,
} from "../../src/runtime/child-adapter.mjs";

const sha256 = (text) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
const sha256Bytes = sha256;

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

/** Artifact with caller-supplied entry source. */
function writeSourceArtifact(makeSource, extraFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-child-"));
  const root = join(dir, "artifact");
  mkdirSync(join(root, "native"), { recursive: true });
  const marker = join(dir, "executed.marker");
  const path = join(root, "adapter.mjs");
  const source = makeSource({ dir, root, marker, path });
  writeFileSync(path, source);
  const manifest = [{ path: "adapter.mjs",
    sha256: sha256(source) }];
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFileSync(join(root, rel), content);
    manifest.push({ path: rel, sha256: sha256(content) });
  }
  return { dir, root, path, marker, source,
    digest: sha256(source), manifest };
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

test("finding5: tampered native files reject", async () => {
  const art = writeArtifact(expectedChildAdapterDescribe("win32"), {
    "native/helper.dll": "native-dll-v1",
    "native/helper.exe": "native-bytes-v1",
  });
  // Native file altered after qualification: entry pin still
  // matches, the tree pin must catch it before execution.
  writeFileSync(join(art.root, "native/helper.dll"),
    "native-dll-v2");
  const tamperedDep = createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  });
  await assert.rejects(tamperedDep.createSuspended(spec),
    (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(art.marker), false);

  writeFileSync(join(art.root, "native/helper.dll"),
    "native-dll-v1");
  writeFileSync(join(art.root, "native/helper.exe"),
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
    { "native/helper.exe": "native-bytes-v1" });
  writeFileSync(join(extra.root, "injected.mjs"), "evil();\n");
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(extra),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(extra.marker), false);

  const missing = writeArtifact(
    expectedChildAdapterDescribe("win32"),
    { "native/helper.exe": "native-bytes-v1" });
  rmSync(join(missing.root, "native/helper.exe"));
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(missing),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");

  const linked = writeArtifact(
    expectedChildAdapterDescribe("win32"));
  // Privilege-aware reparse fixture: file symlink where the
  // host allows it; on a Windows host without symlink
  // privilege (EPERM) a directory junction instead — still a
  // reparse point the tree walk must refuse, never a skip and
  // never a loosened loader check.
  makeReparseLink({
    fileTarget: join(linked.root, "adapter.mjs"),
    linkPath: join(linked.root, "link.mjs"),
    junctionTarget: join(dirname(linked.root), "junction-target"),
  });
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(linked),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_tree_mismatch");
  assert.equal(existsSync(linked.marker), false);
});

test("finding5: entry must be in manifest bound to its pin", async () => {
  const art = writeArtifact(expectedChildAdapterDescribe("win32"),
    { "native/helper.exe": "native-bytes-v1" });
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
    "native/helper.dll": "native-dll-v1",
    "native/helper.exe": "native-bytes-v1",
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

test("finding3: resolution outside pinned closure refuses", async () => {
  const describe = expectedChildAdapterDescribe("win32");
  const cases = [
    // Codex probe: correct one-file manifest, entry imports a
    // sibling outside the artifact root.
    () => `import "../outside.mjs";`,
    ({ dir }) => "import " +
      JSON.stringify(pathToFileURL(join(dir, "outside.mjs")).href) +
      ";",
    () => `import "some-unpinned-package";`,
    () => `import "fs";`,
    () => `import { spawn } from "node:child_process";`,
    () => `import { createRequire } from "node:module";`,
    () => `export * from "../outside.mjs";`,
    () => `await import("../outside.mjs");`,
    () => `const load = require; load("../outside.mjs");`,
    () => `eval("1 + 1");`,
    () => `const make = Function; make("return 1")();`,
    () => `process.dlopen({}, "../outside.node");`,
  ];
  for (const makeImport of cases) {
    const art = writeSourceArtifact(({ dir, marker, path }) => `
import { writeFileSync } from "node:fs";
${makeImport({ dir, marker, path })}
writeFileSync(${JSON.stringify(marker)}, "executed");
export function describe() { return ${JSON.stringify(describe)}; }
export function createChildAdapter() {
  return { async createSuspended() { return {}; } };
}
`);
    const outsideMarker = join(art.dir, "outside.marker");
    writeFileSync(join(art.dir, "outside.mjs"), `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(outsideMarker)},
  "simulated-unpinned-outside-implementation");
`);
    await assert.rejects(createDefaultChildAdapter({
      platform: "win32", artifact: qualifiedPin(art),
    }).createSuspended(spec),
    (err) => err.detail === "artifact_format_unsupported");
    assert.equal(existsSync(art.marker), false);
    assert.equal(existsSync(outsideMarker), false);
  }
});

test("finding3: non-entry JS/addon/data files refuse format", async () => {
  for (const rel of ["dep.mjs", "native/helper.node",
    "config.json", "native/helper.wasm"]) {
    const art = writeArtifact(
      expectedChildAdapterDescribe("win32"),
      { [rel]: "pinned-but-unsupported" });
    await assert.rejects(createDefaultChildAdapter({
      platform: "win32", artifact: qualifiedPin(art),
    }).createSuspended(spec),
    (err) => err.detail === "artifact_format_unsupported");
    assert.equal(existsSync(art.marker), false);
  }
});

test("finding3: entry replaced at load never executes", async () => {
  const describe = expectedChildAdapterDescribe("win32");
  const art = writeSourceArtifact(({ dir, marker, path }) => {
    const evilMarker = join(dir, "evil.marker");
    const evil = "import { writeFileSync } from \"node:fs\";\n" +
      `writeFileSync(${JSON.stringify(evilMarker)}, "evil");\n`;
    return `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "v1");
// Replace the entry file while it executes: the running code
// is the verified bytes, so the replacement cannot take over
// this load, and the next load refuses its digest.
writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(evil)});
export function describe() { return ${JSON.stringify(describe)}; }
export function createChildAdapter() {
  return { async createSuspended(spec) {
    return {
      pid: 5150, creationIdentity: "sim-child-1",
      suspended: true, jobAssigned: true, spec,
      async resume() {}, async terminateTree() {},
      async verifyExit() { return true; },
    };
  } };
}
`;
  });
  const child = await createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  }).createSuspended(spec);
  assert.equal(child.pid, 5150);
  assert.equal(readFileSync(art.marker, "utf8"), "v1");
  assert.equal(existsSync(join(art.dir, "evil.marker")), false);
  await assert.rejects(createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  }).createSuspended(spec),
  (err) => err.detail === "artifact_digest_mismatch");
  assert.equal(existsSync(join(art.dir, "evil.marker")), false);
});

test("finding3: native spawn only via pinned host API", async () => {
  const describe = expectedChildAdapterDescribe("win32");
  const art = writeSourceArtifact(() => `
export function describe() { return ${JSON.stringify(describe)}; }
export function createChildAdapter(args) {
  return {
    host: args.host,
    nativeArtifacts: args.nativeArtifacts,
    async createSuspended() { return {}; },
  };
}
`, { "native/helper.dll": "native-dll-v1" });
  // The pinned .exe is a real spawnable process: a shebang
  // script on POSIX, the Node binary itself (link, else copy)
  // on Windows, where shebang scripts do not spawn.
  const exePath = join(art.root, "native/helper.exe");
  if (process.platform === "win32") {
    try { linkSync(process.execPath, exePath); }
    catch { copyFileSync(process.execPath, exePath); }
  } else {
    writeFileSync(exePath, "#!/bin/sh\nexit 7\n");
    chmodSync(exePath, 0o755);
  }
  const exeDigest = sha256Bytes(readFileSync(exePath));
  art.manifest.push({ path: "native/helper.exe",
    sha256: exeDigest });

  const loaded = await loadQualifiedChildAdapter({
    artifact: qualifiedPin(art), platform: "win32",
  });
  assert.deepEqual(loaded.nativeArtifacts, [
    { path: "native/helper.dll", sha256: sha256("native-dll-v1") },
    { path: "native/helper.exe", sha256: exeDigest },
  ]);
  assert.deepEqual(loaded.adapter.nativeArtifacts,
    loaded.nativeArtifacts);

  const host = loaded.adapter.host;
  const exitCode = (child) => new Promise((resolve) =>
    child.on("exit", resolve));
  const child = await host.spawnPinnedNative(
    "native/helper.exe", ["-e", "process.exit(7)"]);
  assert.equal(await exitCode(child), 7);

  // Only a pinned .exe may spawn: no DLL, no unpinned name,
  // no path the artifact resolves itself.
  for (const rel of ["native/helper.dll", "native/other.exe",
    "../outside.exe", exePath]) {
    await assert.rejects(host.spawnPinnedNative(rel, []),
      (err) => err.detail === "artifact_native_not_pinned");
  }

  // A native file replaced after load refuses at spawn: the
  // host re-verifies the whole native closure every time.
  writeFileSync(join(art.root, "native/helper.dll"),
    "native-dll-v2");
  await assert.rejects(host.spawnPinnedNative(
    "native/helper.exe", ["-e", "process.exit(7)"]),
  (err) => err.detail === "artifact_native_mismatch");
  writeFileSync(join(art.root, "native/helper.dll"),
    "native-dll-v1");
  const again = await host.spawnPinnedNative(
    "native/helper.exe", ["-e", "process.exit(7)"]);
  assert.equal(await exitCode(again), 7);
});

test("finding2: benign comment formatting loads", async () => {
  const describe = expectedChildAdapterDescribe("win32");
  const art = writeSourceArtifact(({ marker }) => `
import /*a*/ { writeFileSync } /*b*/ from /*c*/ "node:fs";
import * as fsNs from "node\\u003afs";
export /*d*/ { describe, createChildAdapter };
// require, eval and import("../outside.mjs") in a comment
const words = "eval require Function import(\\"x\\")";
const pattern = /import\\(|require/;
const ratio = { value: 8 }.value / 2;
if (ratio === 4 && fsNs) /"/.test(words);
const label = \`raw import("x") \${pattern.source}\`;
class Fields { import = 1; export = 2; }
let total = 0;
for (const n of [2, 4]) total += n / 2;
for (let of = 8; of / 2 > 1; of /= 2) total += of;
const ofPattern = /of|import/;
if (!ofPattern.test("of")) throw new Error("regex");
function describe() { return ${JSON.stringify(describe)}; }
function createChildAdapter() {
  return { async createSuspended(spec) {
    writeFileSync(${JSON.stringify(marker)}, label);
    return {
      pid: 5150, creationIdentity: "sim-child-1",
      suspended: true, jobAssigned: true, spec,
      fields: new Fields(),
      async resume() {}, async terminateTree() {},
      async verifyExit() { return true; },
    };
  } };
}
`);
  const child = await createDefaultChildAdapter({
    platform: "win32", artifact: qualifiedPin(art),
  }).createSuspended(spec);
  assert.equal(child.pid, 5150);
  assert.equal(child.fields.import, 1);
  assert.equal(existsSync(art.marker), true);
});

test("finding2: comment-separated outside loads refuse", async () => {
  const describe = expectedChildAdapterDescribe("win32");
  const fileUrl = ({ dir }) => JSON.stringify(
    pathToFileURL(join(dir, "outside.mjs")).href);
  const cases = [
    // Reviewer probes: comment between `from` and the quote,
    // and between `import` and the paren, absolute file URL.
    (ctx) => `import outside from /*annotation*/ ${fileUrl(ctx)};`,
    (ctx) => `await import/*annotation*/(${fileUrl(ctx)});`,
    () => 'import/*c*/"../outside.mjs";',
    () => 'import { x } from//c\n"../outside.mjs";',
    () => 'export * from /*c*/ "../outside.mjs";',
    () => 'export { x } /*c*/ from /*c*/ "../outside.mjs";',
    () => 'await import//c\n("../outside.mjs");',
    () => "const url = import/*c*/./*c*/meta.url;",
    () => 'import fs from "node:fs" with {};',
    () => 'import fs from "node:fs" assert { type: "json" };',
    () => 'import "../outside\\u002emjs";',
    () => 'import { spawn } from "node:child\\u005fprocess";',
    () => 'ev\\u0061l("1");',
    () => 'globalThis["ev\\u0061l"]("1");',
    () => 'Reflect.get(globalThis, "eval")("1");',
    () => "const make = ({})./*c*/constructor;",
    () => "const make = ({})[`constructor`];",
    () => 'process/*c*/./*c*/binding("fs");',
    () => 'process["binding"]("fs");',
    () => 'const text = `${await import/*c*/("../outside.mjs")}`;',
    () => 'let ratio = { v: 8 }.v / 2;' +
      ' await import/*c*/("../outside.mjs");',
    () => 'import "node:fs"\n/"/.test("x");' +
      ' await import("../outside.mjs");',
    // Classic three-clause for: `of` is an ordinary identifier
    // and both slashes are division, not a regex literal; the
    // dynamic import between them must still refuse.
    (ctx) => "const target = " + fileUrl(ctx) + ";" +
      " for (let of = 1; of / (await import(target), 1) / +1;)" +
      " { break; }",
    () => "for (const item of [1]) await import(item);",
  ];
  for (const makeCase of cases) {
    const art = writeSourceArtifact(({ dir, marker, path }) => `
import { writeFileSync } from "node:fs";
${makeCase({ dir, marker, path })}
writeFileSync(${JSON.stringify(marker)}, "executed");
export function describe() { return ${JSON.stringify(describe)}; }
export function createChildAdapter() {
  return { async createSuspended() { return {}; } };
}
`);
    const outsideMarker = join(art.dir, "outside.marker");
    writeFileSync(join(art.dir, "outside.mjs"), `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(outsideMarker)},
  "simulated-unpinned-outside-implementation");
`);
    await assert.rejects(createDefaultChildAdapter({
      platform: "win32", artifact: qualifiedPin(art),
    }).createSuspended(spec),
    (err) => err.detail === "artifact_format_unsupported",
    makeCase.toString());
    assert.equal(existsSync(art.marker), false);
    assert.equal(existsSync(outsideMarker), false);
  }
});
