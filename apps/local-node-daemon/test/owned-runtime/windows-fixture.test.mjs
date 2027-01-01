// PR #133 finding 4 fixture contract: the simulated Windows
// boundary must satisfy the interfaces production actually
// checks, on any host — durability binding platform property
// (Journal.open compares it to the guard platform), journal
// provision/append/reopen through the fixture lock/append/
// anchor mechanics, composition deps shape, and the
// privilege-aware reparse link. Forcing the Windows boundary
// on a POSIX host proves fixture/interface wiring only; it
// is not Windows proof and never loosens a production gate.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compositionDepsForHost, makeReparseLink, makeWindowsFixture,
  SIM_OWNER_SID, windowsCompositionDeps,
} from "../fixtures/windows-protector.mjs";
import { IDS } from "../composition/harness.mjs";

const require = createRequire(import.meta.url);
const { Journal } = require(
  "../../../../packages/local-daemon/dist/journal.js");

test("finding4: durability binding carries platform property", () => {
  const fixture = makeWindowsFixture();
  assert.equal(fixture.durabilityBinding.platform, "windows");
  assert.equal(
    fixture.durabilityBinding.capabilities().platform, "windows");
  const deps = windowsCompositionDeps(fixture);
  assert.equal(deps.durability, fixture.durabilityBinding);
  assert.equal(deps.inspector, fixture.inspector);
  assert.deepEqual(deps.durabilityGuard, {
    platform: "windows",
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
  });
  // Host gate: boundary only on win32, nothing injected POSIX.
  if (process.platform === "win32") {
    assert.equal(compositionDepsForHost().durability.platform,
      "windows");
  } else {
    assert.deepEqual(compositionDepsForHost(), {});
  }
});

test("finding4: journal provisions/appends/reopens via fixture", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "win-fixture-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = makeWindowsFixture();
  const deps = windowsCompositionDeps(fixture);
  const options = {
    dir: join(root, "journal"),
    registrationId: IDS.registrationId,
    continuityAnchorPath: join(root, "journal.anchor.json"),
    durability: deps.durability,
    guard: deps.durabilityGuard,
    inspector: deps.inspector,
  };
  const journal = Journal.open(
    { ...options, provisionNewJournal: true });
  assert.ok(journal.journalId);
  assert.equal(journal.allRecords.length, 1);
  journal.close();
  // Append + anchor publication rode the fixture boundary.
  assert.ok(fixture.appendedPaths.length >= 1);
  assert.ok(fixture.publishedPaths.some(
    (p) => p.endsWith("journal.anchor.json")));
  assert.ok(fixture.createdPaths.some(
    (p) => p.endsWith("writer.lock")));

  const reopened = Journal.open(options);
  assert.equal(reopened.journalId, journal.journalId);
  assert.equal(reopened.allRecords.length, 1);
  reopened.close();

  // A binding whose platform disagrees with the guard still
  // refuses: the fixture fix must not weaken the gate.
  assert.throws(
    () => Journal.open({
      ...options,
      durability: { ...deps.durability, platform: "posix" },
    }),
    (err) => err.code === "durability_platform_mismatch");
});

test("finding4: reparse link is symlink or junction, never skip", (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "win-reparse-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = join(root, "adapter.mjs");
  fs.writeFileSync(target, "export {};\n");
  const linkPath = join(root, "link.mjs");
  const kind = makeReparseLink({
    fileTarget: target,
    linkPath,
    junctionTarget: join(root, "junction-target"),
  });
  assert.ok(kind === "symlink" || kind === "junction", kind);
  // Either shape is a reparse point to lstat-based walks.
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
});
