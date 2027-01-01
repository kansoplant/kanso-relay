// Binding finalization (plan v0.5 §7): once-only journal
// namespace per registration after the receipt, manifest-pointer
// config commit, preflight, claimable only on full PASS.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commitConfigRevision, finalizeBinding,
  initializeJournalNamespaceOnce, journalNamespaceFor,
  readCommittedConfig,
} from "../../src/provision/finalize.mjs";
import { makeHostGuard }
  from "../fixtures/windows-protector.mjs";

// Host boundary: POSIX guard on POSIX, simulated qualified
// Windows binding on Windows — a bare default guard is
// fail-closed on Windows by design, so mechanics tests
// inject the boundary like production does.
const hostGuard = () => makeHostGuard().guard;

const REG = "55555555-5555-4555-8555-555555555555";
const REG2 = "66666666-6666-4666-8666-666666666666";

function root(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "finalize-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return dir;
}

function fakeInitializer(calls) {
  return {
    initialize({ journalDir, anchorPath, registrationId }) {
      calls.push(registrationId);
      fs.writeFileSync(join(journalDir, "journal-000001.seg"),
        "genesis\n", { mode: 0o600 });
      fs.writeFileSync(anchorPath, JSON.stringify({ registrationId }),
        { mode: 0o600 });
      return { journalId: `journal-${registrationId.slice(0, 4)}` };
    },
  };
}

test("journal namespace initializes once per registration, fresh per registration", (t) => {
  const stateRoot = root(t);
  const calls = [];
  const first = initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG,
    journalInitializer: fakeInitializer(calls),
  });
  assert.equal(first.created, true);
  const again = initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG,
    journalInitializer: fakeInitializer(calls),
  });
  assert.equal(again.created, false);
  assert.equal(again.journalId, first.journalId);
  assert.deepEqual(calls, [REG]);
  // A new registration gets its own namespace; the prior one is preserved.
  const second = initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG2,
    journalInitializer: fakeInitializer(calls),
  });
  assert.equal(second.created, true);
  assert.notEqual(second.journalDir, first.journalDir);
  assert.ok(fs.existsSync(join(first.journalDir, "journal-000001.seg")));
});

test("journal content without a marker is ambiguous and refused, never reset", (t) => {
  const stateRoot = root(t);
  const ns = journalNamespaceFor(stateRoot, REG);
  fs.mkdirSync(ns.journalDir, { recursive: true });
  fs.writeFileSync(join(ns.journalDir, "journal-000001.seg"), "foreign\n");
  assert.throws(() => initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG, journalInitializer: fakeInitializer([]),
  }), /journal_namespace_ambiguous/);
  assert.equal(
    fs.readFileSync(join(ns.journalDir, "journal-000001.seg"), "utf8"),
    "foreign\n");
});

test("failed initializer with empty namespace may retry; partial content may not", (t) => {
  const stateRoot = root(t);
  assert.throws(() => initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG,
    journalInitializer: { initialize() { throw new Error("boom"); } },
  }), /boom/);
  const retried = initializeJournalNamespaceOnce({
    guard: hostGuard(),
    stateRoot, registrationId: REG, journalInitializer: fakeInitializer([]),
  });
  assert.equal(retried.created, true);
});

test("manifest-pointer commit: digests verified, stale/conflict refused, crash keeps prior", (t) => {
  const stateRoot = root(t);
  assert.equal(readCommittedConfig(stateRoot, { guard: hostGuard() }), null);
  const first = commitConfigRevision({
    guard: hostGuard(),
    stateRoot, revision: 1,
    files: { "config.json": "{\"v\":1}\n", "registration.json": "{}\n" },
  });
  assert.equal(first.committed, true);
  const idempotent = commitConfigRevision({
    guard: hostGuard(),
    stateRoot, revision: 1,
    files: { "config.json": "{\"v\":1}\n", "registration.json": "{}\n" },
  });
  assert.equal(idempotent.committed, false);
  assert.throws(() => commitConfigRevision({
    guard: hostGuard(),
    stateRoot, revision: 1, files: { "config.json": "{\"v\":2}\n" },
  }), /config_revision_conflict/);
  // Crash mid-publish of revision 2: files written, manifest not
  // yet renamed — revision 1 stays authoritative.
  fs.mkdirSync(join(stateRoot, "config", "revisions", "2"),
    { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(join(stateRoot, "config", "revisions", "2"), 0o700);
  }
  fs.writeFileSync(join(stateRoot, "config", "revisions", "2", "config.json"),
    "{\"v\":2}\n", { mode: 0o600 });
  assert.equal(readCommittedConfig(stateRoot, { guard: hostGuard() }).revision, 1);
  const second = commitConfigRevision({
    guard: hostGuard(),
    stateRoot, revision: 2, files: { "config.json": "{\"v\":2}\n" },
  });
  assert.equal(second.committed, true);
  assert.equal(readCommittedConfig(stateRoot, { guard: hostGuard() }).files["config.json"],
    "{\"v\":2}\n");
  assert.throws(() => commitConfigRevision({
    guard: hostGuard(),
    stateRoot, revision: 1, files: { "config.json": "{\"v\":1}\n" },
  }), /config_revision_stale/);
  // Tampered revision file: digest mismatch refuses the read.
  fs.writeFileSync(join(stateRoot, "config", "revisions", "2", "config.json"),
    "{\"v\":3}\n");
  assert.throws(() => readCommittedConfig(stateRoot, { guard: hostGuard() }),
    /config_manifest_digest_mismatch/);
});

const receipt = {
  registrationId: REG, registrationGeneration: 2, sessionGeneration: 5,
};
const evidence = (blockers, called) => ({
  blockers, preFenceReady: blockers.length === 0,
  outstanding: { called },
});

test("finalizeBinding order: journal, config commit, preflight; PASS claims", async (t) => {
  const stateRoot = root(t);
  const order = [];
  const result = await finalizeBinding({
    guard: hostGuard(),
    stateRoot, registrationId: REG, receipt,
    registrationCache: { registrationId: REG },
    finalConfig: { version: 1, mode: "single_route" },
    revision: 1,
    journalInitializer: {
      initialize(args) {
        order.push("journal");
        return fakeInitializer([]).initialize(args);
      },
    },
    runPreflight: async () => {
      order.push("preflight");
      // Config must already be committed when preflight runs.
      assert.equal(readCommittedConfig(stateRoot, { guard: hostGuard() }).revision, 1);
      return { exitCode: 0, evidence: evidence([], true) };
    },
    approveOutstandingCheckWrite: true,
  });
  assert.deepEqual(order, ["journal", "preflight"]);
  assert.equal(result.claimable, true);
  assert.equal(result.state, "claimable");
  assert.equal(result.journalCreated, true);
});

test("finalizeBinding read-only preflight ending is finalized, not claimable, not PASS", async (t) => {
  const stateRoot = root(t);
  const result = await finalizeBinding({
    guard: hostGuard(),
    stateRoot, registrationId: REG, receipt,
    registrationCache: { registrationId: REG },
    finalConfig: { version: 1 },
    revision: 1,
    journalInitializer: fakeInitializer([]),
    runPreflight: async () => ({
      exitCode: 2,
      evidence: evidence(["outstanding_check_write_not_approved"], false),
    }),
  });
  assert.equal(result.claimable, false);
  assert.equal(result.state, "finalized_preflight_read_only");
  assert.equal(result.preflight.pass, false);
  assert.match(result.preflight.wording, /not PASS/);
});

test("finalizeBinding refuses a mismatched receipt before any write", async (t) => {
  const stateRoot = root(t);
  await assert.rejects(() => finalizeBinding({
    guard: hostGuard(),
    stateRoot, registrationId: REG,
    receipt: { ...receipt, registrationId: REG2 },
    registrationCache: {}, finalConfig: {}, revision: 1,
    journalInitializer: fakeInitializer([]),
    runPreflight: async () => ({ exitCode: 0, evidence: evidence([], true) }),
  }), /registration_receipt_invalid/);
  assert.equal(fs.existsSync(join(stateRoot, "bindings")), false);
});
