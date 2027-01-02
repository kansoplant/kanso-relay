// PR #136 round 3, P1-R2-4/P1-R2-5: identity uniqueness
// and recipient-binding ownership are machine-scoped, not
// bounded by one config's groups/stateRoots. Two disjoint
// configs (separate stateRoots/groups, same OS user) must
// not both register one provider identity, and must not
// both reserve/ready for one binding. Simulated only:
// temp dirs as the OS profile + state roots, fake hashes,
// a child process that only touches the temp state. No
// login, no auth material, no real account, claimable
// stays locked in production wiring (not exercised here).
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
import { AccountGroupAuthority }
  from "../../src/owned-runtime/account-group-authority.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const NOW = 1_800_000_000_000;
const srcUrl = (rel) => pathToFileURL(fileURLToPath(
  new URL(`../../src/${rel}`, import.meta.url))).href;

// One temp dir acts as the OS user profile (HOME /
// USERPROFILE) so the machine catalog lands inside it;
// disjoint configs live in sibling temp state roots.
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "acct-machine-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = isolateMachineCatalog(t);
  const suffix = randomUUID().slice(0, 8);
  const mkConfig = (name, binding, accountIds,
    groupId = `group-${name}`, registryOpts = {}) => {
    const stateRoot = join(dir, name);
    for (const a of accountIds) {
      fs.mkdirSync(join(stateRoot, "accounts", a),
        { recursive: true });
    }
    const groups = validateAccountGroups([{
      groupId, label: name, binding,
      stateRoot, enabled: true,
      accounts: accountIds.map((accountId) => ({
        accountId, label: accountId, enabled: true,
        home: join(stateRoot, "accounts", accountId) })),
    }]);
    const registry = new AccountGroupRegistry(
      { groups, now: () => NOW, ...registryOpts }).load();
    return { groups, registry, stateRoot };
  };
  return { dir, profile, suffix, mkConfig };
}

const snapshot = (accountId, hash, percent = 60) => ({
  accountId, providerIdentityHash: hash, observedAtMs: NOW,
  status: "available", remainingPercent: percent,
  windows: [{ windowMinutes: 300, remainingPercent: percent },
    { windowMinutes: 10080, remainingPercent: percent }],
});

function authorityFor(registry, binding, reservationId) {
  return new AccountGroupAuthority({
    getSupervisor: () => ({ status: () => ({ lease: {
      leaseId: reservationId, healthy: true,
      expiresAtMs: NOW + 3_600_000 } }) }),
    getBinding: () => ({ active: true,
      registrationId: "reg-1", registrationGeneration: 1,
      sessionGeneration: 1, recipientId: binding,
      homeRef: "home-1", homeIdentity: "home-id-1" }),
    registry,
    tracker: { blockerFor: () => null,
      observation: () => ({ validUntilMs: NOW + 60_000 }) },
    binding, claimable: true, now: () => NOW });
}
const readyArgs = { registrationId: "reg-1",
  homeIdentity: "home-id-1" };


// P1-R3-1: verified process exit must not delete delivery
// ownership. in_doubt -> verified exit -> a disjoint config
// still cannot reserve the binding; only exact canonical
// settlement (or exact same-registry handoff, next test)
// reopens it. Pruning (reservation absence, dead owner,
// elapsed grace) never erases the durable delivery hold.
const verifiers = {
  verifyReconciliationReceipt: (receipt) =>
    receipt.receiptId.startsWith("canonical-"),
  verifyHandoffApproval: (approval) =>
    approval.approvalId === "approval-1",
};
const readCatalog = (registry) => JSON.parse(fs.readFileSync(
  join(registry.machineCatalogRoot, "catalog.json"), "utf8"));
const receiptFor = (binding, exact, id) => ({
  kind: "canonical_reconciliation", receiptId: id,
  authority: "relay", binding, ...exact,
  outcome: "acknowledged" });

test("P1-R3-1 in_doubt + verified exit: foreign reserve " +
  "denied until exact settlement", (t) => {
  const fx = fixture(t);
  const binding = `recipient-hold-${fx.suffix}`;
  const a = fx.mkConfig("config-a", binding,
    ["acct-d1", "acct-d2"], "group-config-a", verifiers);
  const b = fx.mkConfig("config-b", binding, ["acct-d3"]);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-d1", `hash-d1-${fx.suffix}`, 80)).ok, true);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-d2", `hash-d2-${fx.suffix}`, 70)).ok, true);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-d3", `hash-d3-${fx.suffix}`, 90)).ok, true);
  const first = a.registry.reserve(
    { binding, launchId: "launch-d1" });
  assert.equal(first.ok, true);
  assert.equal(first.account.accountId, "acct-d1");
  const reservationId = first.reservation.reservationId;
  assert.equal(a.registry.markChildCreated(
    { reservationId, epoch: 1 }).ok, true);
  // Delivery in doubt: durable machine delivery hold is
  // raised apart from the process/reservation claim.
  const unresolved = a.registry.markUnresolved({
    reservationId, attemptId: "attempt-d1",
    reason: "in_doubt" });
  assert.equal(unresolved.code, "reservation_unresolved");
  let catalog = readCatalog(a.registry);
  assert.deepEqual(
    catalog.deliveryHolds[binding].attempts.map(
      (x) => x.attemptId), ["attempt-d1"]);
  assert.equal(catalog.bindings[binding].reservationId,
    reservationId);
  // Verified child exit releases process ownership only:
  // reservation + process claim deleted, barrier + hold
  // stay unresolved, foreign config still cannot reserve.
  assert.equal(a.registry.release({ reservationId, epoch: 1,
    exitProof: { verified: true } }).ok, true);
  assert.equal(a.registry.barrierFor(binding).state,
    "unresolved");
  catalog = readCatalog(a.registry);
  assert.equal(catalog.bindings[binding], undefined);
  assert.deepEqual(
    catalog.deliveryHolds[binding].attempts.map(
      (x) => [x.attemptId, x.stateRoot]),
    [["attempt-d1", a.stateRoot]]);
  const foreign = b.registry.reserve(
    { binding, launchId: "launch-foreign" });
  assert.equal(foreign.ok, false);
  assert.equal(foreign.code, "binding_reserved");
  assert.equal(b.registry.selectForBinding(binding).code,
    "binding_reserved");
  // Pruning cannot erase the hold: age it past every grace
  // and run a foreign catalog transaction (which prunes);
  // reservation absence + dead owner + age prove process
  // exit at most, never delivery settlement.
  catalog.deliveryHolds[binding].raisedAtMs = NOW - 3_600_000;
  catalog.deliveryHolds[binding].attempts[0].owner = {
    ownerId: "gone", pid: 999_999, processStart: "1" };
  fs.writeFileSync(join(a.registry.machineCatalogRoot,
    "catalog.json"), `${JSON.stringify(catalog)}\n`);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-d3", `hash-d3-${fx.suffix}`, 90)).ok, true);
  assert.deepEqual(
    readCatalog(b.registry).deliveryHolds[binding]
      .attempts.map((x) => x.attemptId), ["attempt-d1"]);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign-2" }).code,
  "binding_reserved");
  // Exact canonical settlement removes the hold; only then
  // may the disjoint config reserve the binding.
  const exact = { attemptId: "attempt-d1",
    launchId: "launch-d1", accountId: "acct-d1", epoch: 1 };
  assert.equal(a.registry.settleBarrier(binding, { ...exact,
    receipt: receiptFor(binding, exact, "canonical-d1") }).ok,
  true);
  catalog = readCatalog(a.registry);
  assert.equal(catalog.deliveryHolds[binding], undefined);
  const next = b.registry.reserve(
    { binding, launchId: "launch-after-settlement" });
  assert.equal(next.ok, true);
  assert.equal(next.account.accountId, "acct-d3");
  // Clean release deletes the process claim and leaves no
  // hold behind: the binding is fully reopened.
  assert.equal(b.registry.release({
    reservationId: next.reservation.reservationId,
    epoch: next.reservation.epoch,
    exitProof: { childCreated: false } }).ok, true);
  catalog = readCatalog(b.registry);
  assert.equal(catalog.bindings[binding], undefined);
  assert.equal(catalog.deliveryHolds[binding], undefined);
});

test("P1-R3-1 exact handoff supersedes hold; multi-attempt " +
  "settlement removes only the exact attempt", (t) => {
  const fx = fixture(t);
  const binding = `recipient-handoff-${fx.suffix}`;
  const a = fx.mkConfig("config-a", binding,
    ["acct-h1", "acct-h2"], "group-config-a", verifiers);
  const b = fx.mkConfig("config-b", binding, ["acct-h3"]);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-h1", `hash-h1-${fx.suffix}`, 80)).ok, true);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-h2", `hash-h2-${fx.suffix}`, 70)).ok, true);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-h3", `hash-h3-${fx.suffix}`, 90)).ok, true);
  const first = a.registry.reserve(
    { binding, launchId: "launch-h1" });
  assert.equal(first.ok, true);
  const firstId = first.reservation.reservationId;
  assert.equal(a.registry.markChildCreated(
    { reservationId: firstId, epoch: 1 }).ok, true);
  a.registry.markUnresolved({ reservationId: firstId,
    attemptId: "attempt-h1", reason: "in_doubt" });
  assert.equal(a.registry.release({ reservationId: firstId,
    epoch: 1, exitProof: { verified: true } }).ok, true);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign" }).code,
  "binding_reserved");
  // Exact conditional handoff in the same registry: the
  // approval alone deletes nothing — a foreign reserve in
  // the approve->replacement window is still denied.
  const exact = { attemptId: "attempt-h1",
    launchId: "launch-h1", accountId: "acct-h1", epoch: 1 };
  const toEpoch = a.registry.nextEpoch("group-config-a",
    "acct-h2");
  const approval = { kind: "conditional_handoff",
    approvalId: "approval-1", binding, ...exact,
    toAccountId: "acct-h2", toLaunchId: null, toEpoch,
    approvedBy: "hanah" };
  assert.equal(a.registry.approveHandoff(binding, { ...exact,
    toAccountId: "acct-h2", toLaunchId: null, toEpoch,
    reason: "in-doubt attempt quarantined, new work only",
    approvedBy: "hanah", approval }).ok, true);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign-2" }).code,
  "binding_reserved");
  // The named replacement in the same registry supersedes
  // the hold and reserves; the hold itself stands.
  const replacement = a.registry.reserve(
    { binding, launchId: "launch-h2" });
  assert.equal(replacement.ok, true,
    JSON.stringify(replacement));
  assert.equal(replacement.account.accountId, "acct-h2");
  assert.equal(replacement.reservation.epoch, toEpoch);
  assert.deepEqual(
    readCatalog(a.registry).deliveryHolds[binding]
      .attempts.map((x) => x.attemptId), ["attempt-h1"]);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign-3" }).code,
  "binding_reserved");
  // Replacement delivery also lands in doubt: the hold now
  // names both exact attempts, verified exit included.
  const secondId = replacement.reservation.reservationId;
  assert.equal(a.registry.markChildCreated(
    { reservationId: secondId, epoch: toEpoch }).ok, true);
  a.registry.markUnresolved({ reservationId: secondId,
    attemptId: "attempt-h2", reason: "in_doubt" });
  assert.equal(a.registry.release({ reservationId: secondId,
    epoch: toEpoch, exitProof: { verified: true } }).ok,
  true);
  assert.deepEqual(
    readCatalog(a.registry).deliveryHolds[binding]
      .attempts.map((x) => x.attemptId),
    ["attempt-h1", "attempt-h2"]);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign-4" }).code,
  "binding_reserved");
  // Settling the first attempt exactly leaves the second
  // attempt's hold standing; foreign reserve still denied.
  assert.equal(a.registry.settleBarrier(binding, { ...exact,
    receipt: receiptFor(binding, exact, "canonical-h1") }).ok,
  true);
  assert.deepEqual(
    readCatalog(a.registry).deliveryHolds[binding]
      .attempts.map((x) => x.attemptId), ["attempt-h2"]);
  assert.equal(b.registry.reserve(
    { binding, launchId: "launch-foreign-5" }).code,
  "binding_reserved");
  // Settling the last exact attempt removes the hold and
  // only then may the disjoint config reserve.
  const exact2 = { attemptId: "attempt-h2",
    launchId: "launch-h2", accountId: "acct-h2",
    epoch: toEpoch };
  assert.equal(a.registry.settleBarrier(binding, { ...exact2,
    receipt: receiptFor(binding, exact2, "canonical-h2") }).ok,
  true);
  assert.equal(readCatalog(a.registry)
    .deliveryHolds[binding], undefined);
  const next = b.registry.reserve(
    { binding, launchId: "launch-after-handoff" });
  assert.equal(next.ok, true);
  assert.equal(next.account.accountId, "acct-h3");
});
