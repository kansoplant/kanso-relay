// PR #136 round 4, P2-R4-1: a loader's barrier-to-hold
// backfill must not resurrect a machine delivery hold
// after exact canonical settlement. The loader reads the
// barrier, pauses at the catalog raise boundary while a
// real settler process tries to settle that exact
// attempt, then raises. Backfill holds the group lock
// across read + raise, so the settler serializes after
// it and its settlement removes the hold for good; a
// disjoint config can then reserve immediately. Without
// that serialization the settler completes during the
// pause and the stale backfill re-adds a phantom hold.
// Simulated only: temp profile/state roots, fake hashes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateAccountGroups }
  from "../../src/owned-runtime/account-groups.mjs";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { AccountMachineCatalog }
  from "../../src/owned-runtime/account-machine-catalog.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const NOW = 1_800_000_000_000;
const srcFile = (rel) => fileURLToPath(
  new URL(`../../src/${rel}`, import.meta.url));
const snapshot = (accountId, hash) => ({
  accountId, providerIdentityHash: hash, observedAtMs: NOW,
  status: "available", remainingPercent: 80,
  windows: [{ windowMinutes: 300, remainingPercent: 80 },
    { windowMinutes: 10080, remainingPercent: 80 }],
});
const verifiers = {
  verifyReconciliationReceipt: (receipt) =>
    receipt.receiptId.startsWith("canonical-"),
};

test("P2-R4-1 loader backfill vs settler: no phantom " +
  "hold after exact settlement", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "acct-r5-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = isolateMachineCatalog(t);
  const suffix = randomUUID().slice(0, 8);
  const binding = `recipient-r5-${suffix}`;
  const mkConfig = (name, accountId) => {
    const stateRoot = join(dir, name);
    fs.mkdirSync(join(stateRoot, "accounts", accountId),
      { recursive: true });
    const raw = [{
      groupId: `group-${name}`, label: name, binding,
      stateRoot, enabled: true,
      accounts: [{ accountId, label: accountId,
        enabled: true,
        home: join(stateRoot, "accounts", accountId) }],
    }];
    const groups = validateAccountGroups(raw);
    const registry = new AccountGroupRegistry(
      { groups, now: () => NOW, ...verifiers }).load();
    return { raw, groups, registry, stateRoot, accountId };
  };
  const a = mkConfig("config-a", "acct-r5-a");
  const b = mkConfig("config-b", "acct-r5-b");
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-r5-a", `hash-r5-a-${suffix}`)).ok, true);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-r5-b", `hash-r5-b-${suffix}`)).ok, true);
  const first = a.registry.reserve(
    { binding, launchId: "launch-r5" });
  assert.equal(first.ok, true);
  const reservationId = first.reservation.reservationId;
  assert.equal(a.registry.markChildCreated(
    { reservationId, epoch: 1 }).ok, true);
  a.registry.markUnresolved({ reservationId,
    attemptId: "attempt-r5", reason: "in_doubt" });
  assert.equal(a.registry.release({ reservationId, epoch: 1,
    exitProof: { verified: true } }).ok, true);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign" }).code,
  "binding_reserved");
  // Legacy gap: barrier durable, machine hold absent, so
  // the next loader's backfill is what raises the hold.
  const catalogPath = join(
    a.registry.machineCatalogRoot, "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath,
    "utf8"));
  delete catalog.deliveryHolds[binding];
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);

  const exact = { attemptId: "attempt-r5",
    launchId: "launch-r5", accountId: "acct-r5-a", epoch: 1 };
  const jobPath = join(dir, "settle-job.json");
  const resultPath = join(dir, "settle-result.json");
  fs.writeFileSync(jobPath, JSON.stringify({
    raw: a.raw, binding, exact,
    receipt: { kind: "canonical_reconciliation",
      receiptId: "canonical-r5", authority: "relay",
      binding, ...exact, outcome: "acknowledged" },
    resultPath,
  }));
  const settlerPath = join(dir, "settler.mjs");
  fs.writeFileSync(settlerPath, `
import fs from "node:fs";
import { validateAccountGroups } from ${JSON.stringify(
    pathToFileURL(srcFile(
      "owned-runtime/account-groups.mjs")).href)};
import { AccountGroupRegistry } from ${JSON.stringify(
    pathToFileURL(srcFile(
      "owned-runtime/account-group-registry.mjs")).href)};
const job = JSON.parse(fs.readFileSync(process.argv[2],
  "utf8"));
const registry = new AccountGroupRegistry({
  groups: validateAccountGroups(job.raw),
  now: () => ${NOW},
  verifyReconciliationReceipt: (r) =>
    r.receiptId.startsWith("canonical-"),
}).load();
const result = registry.settleBarrier(job.binding,
  { ...job.exact, receipt: job.receipt });
fs.writeFileSync(job.resultPath, JSON.stringify(result));
`);

  // Pause the loader at its first backfill raise while
  // the settler process runs: with the group lock held
  // across read + raise the settler cannot settle until
  // the loader finishes; without it, it settles here and
  // the stale raise resurrects the hold.
  const original = AccountMachineCatalog.prototype
    .raiseDeliveryHold;
  let child = null;
  AccountMachineCatalog.prototype.raiseDeliveryHold =
    function patched(args) {
      if (!child) {
        child = spawn(process.execPath,
          [settlerPath, jobPath], {
            env: { ...process.env, HOME: profile,
              USERPROFILE: profile },
            stdio: "ignore",
          });
        Atomics.wait(new Int32Array(
          new SharedArrayBuffer(4)), 0, 0, 1500);
      }
      return original.call(this, args);
    };
  try {
    new AccountGroupRegistry(
      { groups: a.groups, now: () => NOW, ...verifiers })
      .load();
  } finally {
    AccountMachineCatalog.prototype.raiseDeliveryHold =
      original;
  }
  assert.ok(child, "loader backfill raise was reached");
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => code === 0
      ? resolve() : reject(new Error(`settler exit ${code}`)));
  });
  assert.equal(JSON.parse(fs.readFileSync(resultPath,
    "utf8")).ok, true);
  const after = JSON.parse(fs.readFileSync(catalogPath,
    "utf8"));
  assert.equal(after.deliveryHolds?.[binding], undefined,
    "settled attempt's hold must not be resurrected");
  const next = b.registry.reserve(
    { binding, launchId: "launch-after-settlement" });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.account.accountId, "acct-r5-b");
});
