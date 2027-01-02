// Slice A account-groups simulation (plan v0.7 §7/§9):
// two-group isolation, no spillover on exhaustion, local
// reservation + live-owner load, disable mid-session,
// reconciliation barrier, config v2 / v1 refusal, and the
// claimable=false lock until Slice B's qualified probe.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateAccountGroups, quotaSnapshotBlocker,
} from "../../src/owned-runtime/account-groups.mjs";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { createReservationClient }
  from "../../src/owned-runtime/reservation-client.mjs";
import { AccountGroupAuthority }
  from "../../src/owned-runtime/account-group-authority.mjs";
import { createQuotaTracker }
  from "../../src/owned-runtime/quota-observation.mjs";
import { validateOwnedRuntimeConfig }
  from "../../src/owned-runtime/config.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const NOW = 1_800_000_000_000;

function fixture(t, registryOpts = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "acct-groups-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  isolateMachineCatalog(t);
  const mk = (groupId, binding, accounts) => {
    const stateRoot = join(dir, groupId);
    for (const a of accounts) {
      fs.mkdirSync(join(stateRoot, "accounts", a), { recursive: true });
    }
    return { groupId, binding, stateRoot, enabled: true,
      accounts: accounts.map((accountId) => ({
        accountId, label: accountId, enabled: true,
        home: join(stateRoot, "accounts", accountId) })) };
  };
  const groups = validateAccountGroups([
    mk("group-a", "binding-a", ["acct-a1", "acct-a2"]),
    mk("group-b", "binding-b", ["acct-b1"]),
  ]);
  let now = NOW;
  const registry = new AccountGroupRegistry(
    { groups, now: () => now, ...registryOpts }).load();
  return { dir, groups, registry,
    setNow: (v) => { now = v; }, now: () => now };
}

const snapshot = (accountId, percent, over = {}) => ({
  accountId, providerIdentityHash: `hash-${accountId}`,
  observedAtMs: NOW, status: "available",
  remainingPercent: percent,
  windows: [{ windowMinutes: 300, remainingPercent: percent },
    { windowMinutes: 10080, remainingPercent: percent }],
  ...over,
});

function ready(fx, groupId, accountId, percent) {
  const result = fx.registry.recordQuotaSnapshot(
    groupId, snapshot(accountId, percent));
  assert.equal(result.ok, true);
}

test("selection stays in group; exhaustion never spills over", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 40);
  ready(fx, "group-a", "acct-a2", 80);
  ready(fx, "group-b", "acct-b1", 99);
  const selected = fx.registry.selectForBinding("binding-a");
  assert.equal(selected.ok, true);
  assert.equal(selected.account.accountId, "acct-a2");
  // Exhaust both A accounts: B's 99% is never borrowed.
  fx.registry.recordQuotaSnapshot("group-a",
    snapshot("acct-a1", 0, { status: "quota_exhausted" }));
  fx.registry.recordQuotaSnapshot("group-a",
    snapshot("acct-a2", 0, { status: "quota_exhausted" }));
  const refused = fx.registry.selectForBinding("binding-a");
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "quota_exhausted");
  assert.equal(
    fx.registry.selectForBinding("binding-b").account.accountId,
    "acct-b1");
});

test("adding an account to group A leaves group B untouched", (t) => {
  const fx = fixture(t);
  ready(fx, "group-b", "acct-b1", 50);
  const stateB = join(fx.groups[1].stateRoot,
    "account-group-registry.json");
  const before = fs.readFileSync(stateB, "utf8");
  const homeA3 = join(fx.groups[0].stateRoot, "accounts", "acct-a3");
  fs.mkdirSync(homeA3, { recursive: true });
  const groups2 = validateAccountGroups([
    { ...fx.groups[0], accounts: [...fx.groups[0].accounts,
      { accountId: "acct-a3", label: "a3", home: homeA3,
        enabled: true }] },
    fx.groups[1],
  ]);
  fx.registry.refreshGroups(groups2);
  ready(fx, "group-a", "acct-a3", 70);
  assert.equal(fs.readFileSync(stateB, "utf8"), before);
  assert.equal(fx.registry.status()[1].accounts[0].status, "ready");
});

test("reservation exclusive, epoch heartbeat, release after exit", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  ready(fx, "group-a", "acct-a2", 60);
  const first = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-1" });
  assert.equal(first.ok, true);
  assert.equal(first.reservation.epoch, 1);
  // One live launch per binding: a second reserve for the
  // same binding refuses even though another account is free.
  const second = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-2" });
  assert.equal(second.ok, false);
  assert.equal(second.code, "binding_reserved");
  const third = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-3" });
  assert.equal(third.ok, false);
  assert.equal(third.code, "binding_reserved");
  // Heartbeat fences on epoch.
  assert.equal(fx.registry.heartbeat({
    reservationId: first.reservation.reservationId, epoch: 99,
  }).ok, false);
  assert.equal(fx.registry.heartbeat({
    reservationId: first.reservation.reservationId, epoch: 1,
  }).ok, true);
  // Child created: release without verified exit quarantines.
  fx.registry.markChildCreated({
    reservationId: first.reservation.reservationId, epoch: 1 });
  const refused = fx.registry.release({
    reservationId: first.reservation.reservationId, epoch: 1,
    exitProof: null });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "reservation_unresolved");
  assert.equal(fx.registry.barrierBlocker("binding-a"),
    "reconciliation_barrier");
  // The refused second reserve created nothing: the other
  // account stays unreserved behind the barrier.
  const other = fx.registry.status()[0].accounts.find(
    (a) => a.accountId !== first.account.accountId);
  assert.equal(other.reserved, false);
});

test("second load never reconciles a live owner's reservation", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  const reserved = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-1" });
  assert.equal(reserved.ok, true);
  // A second reader over the same state: the owner process
  // is alive, so load must not quarantine or barrier it.
  // Proven-dead-owner crash recovery is covered with a real
  // child process in account-concurrency.test.mjs.
  const reader = new AccountGroupRegistry(
    { groups: fx.groups, now: () => NOW }).load();
  const account = reader.status()[0].accounts.find(
    (a) => a.accountId === reserved.account.accountId);
  assert.equal(account.status, "ready");
  assert.equal(account.reserved, true);
  assert.equal(reader.barrierBlocker("binding-a"), null);
  // The reserved account is fenced, the owner still works.
  assert.equal(reader.heartbeat({
    reservationId: reserved.reservation.reservationId, epoch: 1,
  }).code, "reservation_fencing");
  assert.equal(fx.registry.heartbeat({
    reservationId: reserved.reservation.reservationId, epoch: 1,
  }).ok, true);
});

test("crash recovery quarantines and barriers, never adopts", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  const reserved = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-1" });
  assert.equal(reserved.ok, true);
  // Simulate crash under the exact-owner contract (P1-4):
  // the recorded owner process is proven dead, so the
  // recovering load quarantines + barriers (P1-2) instead
  // of adopting the reservation.
  const accountId = reserved.account.accountId;
  const deadOwner = { ownerId: "gone", pid: 999_999,
    processStart: "1" };
  const statePath = join(fx.dir, "group-a",
    "account-group-registry.json");
  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  persisted.reservations[accountId].owner = deadOwner;
  fs.writeFileSync(statePath, `${JSON.stringify(persisted)}\n`);
  const lockPath = join(fx.dir, "group-a", "reservations",
    `${accountId}.lock`);
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  lock.owner = deadOwner;
  fs.writeFileSync(lockPath, `${JSON.stringify(lock)}\n`);
  const recovered = new AccountGroupRegistry(
    { groups: fx.groups, now: () => NOW }).load();
  const status = recovered.status()[0];
  const account = status.accounts.find(
    (a) => a.accountId === accountId);
  assert.equal(account.status, "quarantined");
  assert.equal(account.reserved, true);
  assert.equal(recovered.barrierBlocker("binding-a"),
    "reconciliation_barrier");
  assert.equal(recovered.selectForBinding("binding-a").ok, false);
  // Bare receipt / omitted attempt never settles (P1-2).
  assert.equal(recovered.settleBarrier("binding-a", {
    launchId: "launch-1", receipt: "ack-receipt-1" }).ok, false);
  // Process-only crash attempt settles on exact identity +
  // verified exit proof; no canonical receipt invented.
  const settled = recovered.settleBarrier("binding-a", {
    attemptId: "process:launch-1", launchId: "launch-1",
    accountId, epoch: 1,
    exitProof: { verified: true } });
  assert.equal(settled.ok, true);
  assert.equal(recovered.barrierBlocker("binding-a"), null);
});

test("handoff: old attempt quarantined, only named launch claims", (t) => {
  const fx = fixture(t, {
    verifyHandoffApproval: () => true });
  ready(fx, "group-a", "acct-a1", 60);
  ready(fx, "group-a", "acct-a2", 60);
  const reserved = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-1" });
  fx.registry.markUnresolved({
    reservationId: reserved.reservation.reservationId,
    attemptId: "attempt-1", reason: "in_doubt" });
  assert.equal(fx.registry.selectForBinding("binding-a").code,
    "reconciliation_barrier");
  const other = reserved.account.accountId === "acct-a1"
    ? "acct-a2" : "acct-a1";
  // Handoff while process ownership held refuses (P1-2).
  const exact = { attemptId: "attempt-1", launchId: "launch-1",
    accountId: reserved.account.accountId, epoch: 1 };
  const approval = { kind: "conditional_handoff",
    approvalId: "approval-1", binding: "binding-a", ...exact,
    toAccountId: other, toLaunchId: "launch-2", toEpoch: 1,
    approvedBy: "hanah" };
  const handoffArgs = { ...exact, toAccountId: other,
    toLaunchId: "launch-2", toEpoch: 1,
    reason: "attempt in-doubt, new work only",
    approvedBy: "hanah", approval };
  assert.equal(fx.registry.approveHandoff(
    "binding-a", handoffArgs).ok, false);
  // Verified exit releases process ownership only; the
  // delivery attempt stays barrier-unresolved.
  const released = fx.registry.release({
    reservationId: reserved.reservation.reservationId, epoch: 1,
    exitProof: { verified: true } });
  assert.equal(released.ok, true);
  assert.equal(fx.registry.barrierBlocker("binding-a"),
    "reconciliation_barrier");
  const handoff = fx.registry.approveHandoff(
    "binding-a", handoffArgs);
  assert.equal(handoff.ok, true);
  assert.equal(handoff.barrier.handoff.oldAttemptDisposition,
    "quarantined_not_replayed");
  assert.equal(fx.registry.barrierBlocker("binding-a",
    { accountId: other, launchId: "launch-2", epoch: 1 }), null);
  assert.equal(fx.registry.barrierBlocker("binding-a",
    { accountId: reserved.account.accountId,
      launchId: "launch-1" }), "reconciliation_barrier");
});

test("disable mid-session fences heartbeat and selection", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  const reserved = fx.registry.reserve(
    { binding: "binding-a", launchId: "launch-1" });
  const disabled = validateAccountGroups([
    { ...fx.groups[0], accounts: fx.groups[0].accounts.map((a) =>
      a.accountId === reserved.account.accountId
        ? { ...a, enabled: false } : a) },
    fx.groups[1],
  ]);
  fx.registry.refreshGroups(disabled);
  const beat = fx.registry.heartbeat({
    reservationId: reserved.reservation.reservationId, epoch: 1 });
  assert.equal(beat.ok, false);
  assert.equal(beat.code, "account_disabled");
});

test("canonical home alias and duplicate membership refuse", (t) => {
  const fx = fixture(t);
  const homeA1 = fx.groups[0].accounts[0].home;
  const alias = join(fx.groups[1].stateRoot, "accounts", "alias");
  fs.symlinkSync(homeA1, alias, "dir");
  assert.throws(() => validateAccountGroups([
    fx.groups[0],
    { ...fx.groups[1], accounts: [
      { accountId: "acct-b9", label: "b9", home: alias,
        enabled: true }] },
  ]), /account_groups_config_invalid/);
  assert.throws(() => validateAccountGroups([
    fx.groups[0],
    { ...fx.groups[1], accounts: [
      { accountId: "acct-a1", label: "dup",
        home: fx.groups[1].accounts[0].home, enabled: true }] },
  ]), /account_groups_config_invalid/);
});

test("quota freshness: stale, future skew, unknown refuse", () => {
  assert.equal(quotaSnapshotBlocker(
    snapshot("acct-a1", 50), NOW, "acct-a1"), null);
  assert.equal(quotaSnapshotBlocker(snapshot("acct-a1", 50,
    { observedAtMs: NOW - 600_001 }), NOW, "acct-a1"),
  "quota_stale");
  assert.equal(quotaSnapshotBlocker(snapshot("acct-a1", 50,
    { observedAtMs: NOW + 5_001 }), NOW, "acct-a1"),
  "quota_unknown");
  assert.equal(quotaSnapshotBlocker(null, NOW, "acct-a1"),
    "quota_unknown");
  assert.equal(quotaSnapshotBlocker(
    snapshot("acct-a1", 50, { windows: [] }), NOW, "acct-a1"),
  "quota_unknown");
  // Slice B shape: probedAtMs/exhausted/windows object.
  assert.equal(quotaSnapshotBlocker({
    accountId: "acct-a1", providerIdentityHash: "h",
    probedAtMs: NOW, status: "exhausted",
    remainingPercent: 0,
    windows: { primary: { windowDurationMins: 300,
      remainingPercent: 0 },
    secondary: { windowDurationMins: 10080,
      remainingPercent: 40 } },
  }, NOW, "acct-a1"), "quota_exhausted");
});

test("provider identity mismatch quarantines, never rebinds", (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  const result = fx.registry.recordQuotaSnapshot("group-a",
    snapshot("acct-a1", 60,
      { providerIdentityHash: "someone-else" }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "provider_identity_mismatch");
  assert.equal(fx.registry.status()[0].accounts[0].status,
    "quarantined");
});

test("claimable lock: no probe, no reservation, authority refuses", async (t) => {
  const fx = fixture(t);
  ready(fx, "group-a", "acct-a1", 60);
  const client = createReservationClient({
    registry: fx.registry, binding: "binding-a",
    now: () => NOW, claimable: false, probe: null });
  await assert.rejects(
    () => client.acquire({ launchId: "launch-1" }),
    /account_group_claimable_locked/);
  assert.equal(fx.registry.status()[0].accounts[0].reserved, false);
  const authority = new AccountGroupAuthority({
    getSupervisor: () => null,
    getBinding: () => ({ active: true }),
    registry: fx.registry, tracker: createQuotaTracker(),
    binding: "binding-a", claimable: false, now: () => NOW });
  assert.equal(authority.claimable, false);
  assert.equal(authority.readiness({}).code,
    "account_group_claimable_locked");
  const denied = await authority.check({
    registrationId: "r", registrationGeneration: 1,
    sessionGeneration: 1, recipientId: "binding-a",
    homeRef: "home-a" });
  assert.equal(denied.kind, "denied");
});

test("qualified probe seam reserves in-group with fresh quota", async (t) => {
  const fx = fixture(t);
  const probe = async (account) => snapshot(account.accountId, 55);
  probe.qualified = true;
  const tracker = createQuotaTracker({ now: () => NOW });
  const client = createReservationClient({
    registry: fx.registry, binding: "binding-a", probe,
    tracker, now: () => NOW, claimable: true });
  const grant = await client.acquire({ launchId: "launch-1" });
  assert.equal(grant.accountId.startsWith("acct-a"), true);
  assert.equal(grant.epoch, 1);
  assert.equal(tracker.blockerFor({
    accountId: grant.accountId, reservationId: grant.leaseId }),
  null);
  const renewed = await client.renew({ leaseId: grant.leaseId });
  assert.equal(renewed.ok, true);
  const released = await client.release({ leaseId: grant.leaseId });
  assert.equal(released.ok, true);
});

test("authority: fresh exact-binding quota passes all gates", async (t) => {
  const fx = fixture(t);
  let now = NOW;
  const tracker = createQuotaTracker({ now: () => now });
  const probe = async (account) => snapshot(account.accountId, 55);
  probe.qualified = true;
  const client = createReservationClient({
    registry: fx.registry, binding: "binding-a", probe,
    tracker, now: () => now, claimable: true });
  const grant = await client.acquire({ launchId: "launch-1" });
  // Real tracker, fresh quota bound to exactly this
  // account + reservation: blockerFor returns null.
  assert.equal(tracker.blockerFor({
    accountId: grant.accountId, reservationId: grant.leaseId }),
  null);
  const binding = { active: true, registrationId: "reg-1",
    registrationGeneration: 1, sessionGeneration: 1,
    recipientId: "binding-a", homeRef: "home-a",
    homeIdentity: "home-id-a" };
  const authorityWith = (over = {}) => new AccountGroupAuthority({
    getSupervisor: () => ({ status: () => ({ lease: {
      leaseId: grant.leaseId, healthy: true,
      expiresAtMs: NOW + 3_600_000 } }) }),
    getBinding: () => binding, registry: fx.registry,
    tracker, binding: "binding-a", claimable: true,
    now: () => now, ...over });
  const authority = authorityWith();
  const readyArgs = { registrationId: "reg-1",
    homeIdentity: "home-id-a" };
  const leaseArgs = { leaseId: grant.leaseId, epoch: grant.epoch,
    homeIdentity: "home-id-a", registrationId: "reg-1" };
  const checkArgs = { registrationId: "reg-1",
    registrationGeneration: 1, sessionGeneration: 1,
    recipientId: "binding-a", homeRef: "home-a",
    expectedPoolLeaseRef: grant.leaseId,
    expectedFencingEpoch: grant.epoch,
    expectedOwnership: "owned", expectedLeaseScope: "session" };
  assert.deepEqual(authority.readiness(readyArgs),
    { ok: true, homeIdentity: "home-id-a" });
  const finalGate = authority.checkLease(leaseArgs);
  assert.equal(finalGate.ok, true);
  assert.ok(finalGate.validUntilMs > NOW);
  const checked = await authority.check(checkArgs);
  assert.equal(checked.kind, "ok");
  assert.equal(checked.poolLeaseRef, grant.leaseId);
  assert.equal(checked.fencingEpoch, grant.epoch);
  assert.equal(authority.snapshot()[0].claimable, true);
  // Another reservation's snapshot is not evidence here.
  tracker.observe(snapshot(grant.accountId, 55),
    { reservationId: "other-reservation" });
  assert.equal(authority.readiness(readyArgs).code,
    "quota_unknown");
  // Exhausted exact-binding quota refuses at the final gate.
  tracker.observe(snapshot(grant.accountId, 0,
    { status: "quota_exhausted" }),
  { reservationId: grant.leaseId });
  assert.equal(authority.checkLease(leaseArgs).code,
    "quota_exhausted");
  // Fresh again passes; past the 600s cap it is stale.
  tracker.observe(snapshot(grant.accountId, 55),
    { reservationId: grant.leaseId });
  assert.equal(authority.readiness(readyArgs).ok, true);
  now = NOW + 600_001;
  assert.equal(authority.readiness(readyArgs).code, "quota_stale");
  assert.equal((await authority.check(checkArgs)).reasonCode,
    "quota_stale");
  // Absent tracker is unknown, never a pass; the
  // qualification lock still wins over everything.
  assert.equal(authorityWith({ tracker: null })
    .readiness(readyArgs).code, "quota_unknown");
  const locked = authorityWith({ claimable: false });
  assert.equal(locked.readiness(readyArgs).code,
    "account_group_claimable_locked");
  assert.equal(locked.checkLease(leaseArgs).code,
    "account_group_claimable_locked");
});

function ownedBase(fx) {
  return {
    version: 2, stateRoot: join(fx.dir, "state"),
    nodeId: "123e4567-e89b-42d3-a456-426614174000",
    accountId: "acct-a1", homeIdentity: "home-a1",
    accountHomeIdentity: "acct-home-a1", homeRef: "home-a",
    workspaceRef: "ws-a", homeBareName: ".codex-a1",
    codexHome: fx.groups[0].accounts[0].home,
    cwd: "/sim/work", executable: "/sim/codex",
    model: "model-a", allowedModels: ["model-a"],
    policy: { sandbox: "readOnly", approval: "on-request",
      networkAccess: false, mcpServers: [] },
    providerVersionPin: "1.2.3",
    accountGroups: fx.groups,
  };
}

test("config v2 accepts accountGroups; v1 Pool refuses migrate", (t) => {
  const fx = fixture(t);
  const cfg = validateOwnedRuntimeConfig(ownedBase(fx));
  assert.equal(cfg.version, 2);
  assert.equal(cfg.accountGroups.length, 2);
  assert.equal("pool" in cfg, false);
  assert.throws(() => validateOwnedRuntimeConfig({
    ...ownedBase(fx), version: 1,
    pool: { endpoint: "https://pool.example",
      credentialRef: { kind: "env", name: "POOL_TOKEN" } },
  }), /owned_runtime_config_v1_pool_migration_required/);
  assert.throws(() => validateOwnedRuntimeConfig({
    ...ownedBase(fx),
    profileHomes: { tk1: {} },
  }), /owned_runtime_config_v1_pool_migration_required/);
  // Declared account/home must be a group account.
  assert.throws(() => validateOwnedRuntimeConfig({
    ...ownedBase(fx), accountId: "acct-unknown",
  }), /owned_runtime_config_invalid/);
});
