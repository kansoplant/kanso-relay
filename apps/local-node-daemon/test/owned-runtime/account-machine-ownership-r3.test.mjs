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

test("P1-R2-4 disjoint configs: second identity refused", (t) => {
  const fx = fixture(t);
  const hash = `hash-shared-${fx.suffix}`;
  const a = fx.mkConfig("config-a",
    `recipient-a-${fx.suffix}`, ["acct-a1", "acct-a2"]);
  const b = fx.mkConfig("config-b",
    `recipient-b-${fx.suffix}`, ["acct-b1"]);
  // Same machine catalog despite disjoint stateRoots.
  assert.equal(a.registry.machineCatalogRoot,
    b.registry.machineCatalogRoot);
  assert.ok(a.registry.machineCatalogRoot
    .startsWith(fx.profile));
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a", snapshot("acct-a1", hash, 50)).ok, true);
  // Config B registering the same provider identity in a
  // different home/group/stateRoot: refused + quarantined,
  // never selectable, while config A keeps working.
  const dup = b.registry.recordQuotaSnapshot(
    "group-config-b", snapshot("acct-b1", hash, 90));
  assert.equal(dup.ok, false);
  assert.equal(dup.code, "duplicate_provider_identity");
  assert.equal(dup.status, "quarantined");
  assert.equal(b.registry.selectForBinding(
    `recipient-b-${fx.suffix}`).ok, false);
  assert.equal(b.registry.status()[0].accounts[0].status,
    "quarantined");
  // Same groupId/accountId in a disjoint config but a
  // different home is still a second home for the one
  // identity, not the same account refreshing its claim.
  const c = fx.mkConfig("config-c",
    `recipient-c-${fx.suffix}`, ["acct-a1"],
    "group-config-a");
  const dupHome = c.registry.recordQuotaSnapshot(
    "group-config-a", snapshot("acct-a1", hash, 90));
  assert.equal(dupHome.ok, false);
  assert.equal(dupHome.code, "duplicate_provider_identity");
  assert.equal(c.registry.selectForBinding(
    `recipient-c-${fx.suffix}`).ok, false);
  // Same config still works: a second, distinct identity
  // in config A registers, selects and reserves.
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-a2", `hash-a2-${fx.suffix}`, 80)).ok, true);
  const selected = a.registry.selectForBinding(
    `recipient-a-${fx.suffix}`);
  assert.equal(selected.ok, true);
  assert.equal(selected.account.accountId, "acct-a2");
  const reserved = a.registry.reserve({
    binding: `recipient-a-${fx.suffix}`,
    launchId: "launch-a" });
  assert.equal(reserved.ok, true);
  // The durable catalog names the identity claim once.
  const catalog = JSON.parse(fs.readFileSync(join(
    a.registry.machineCatalogRoot, "catalog.json"), "utf8"));
  assert.equal(catalog.identities[hash].accountId, "acct-a1");
  assert.equal(catalog.identities[hash].stateRoot,
    a.stateRoot);
});

test("P1-R2-5 two configs/accounts, one binding owner", (t) => {
  const fx = fixture(t);
  const binding = `recipient-shared-${fx.suffix}`;
  const a = fx.mkConfig("config-a", binding,
    ["acct-c1", "acct-c1b"]);
  const b = fx.mkConfig("config-b", binding, ["acct-c2"]);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-c1", `hash-c1-${fx.suffix}`, 50)).ok, true);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-c1b", `hash-c1b-${fx.suffix}`, 40)).ok,
  true);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-c2", `hash-c2-${fx.suffix}`, 90)).ok, true);
  const first = a.registry.reserve(
    { binding, launchId: "launch-1" });
  assert.equal(first.ok, true);
  assert.equal(first.account.accountId, "acct-c1");
  // Second account in the SAME config: binding already
  // owned, refused even though acct-c1b is free.
  const sameConfig = a.registry.reserve(
    { binding, launchId: "launch-2" });
  assert.equal(sameConfig.ok, false);
  assert.equal(sameConfig.code, "binding_reserved");
  // Second account in a DISJOINT config (own stateRoot):
  // refused by the machine catalog, and not selectable.
  const otherConfig = b.registry.reserve(
    { binding, launchId: "launch-3" });
  assert.equal(otherConfig.ok, false);
  assert.equal(otherConfig.code, "binding_reserved");
  assert.equal(b.registry.selectForBinding(binding).code,
    "binding_reserved");
  // The owner proceeds; only its authority is ready.
  assert.equal(a.registry.markChildCreated({
    reservationId: first.reservation.reservationId,
    epoch: 1 }).ok, true);
  assert.equal(a.registry.markActivated({
    reservationId: first.reservation.reservationId,
    epoch: 1 }).ok, true);
  assert.equal(authorityFor(a.registry, binding,
    first.reservation.reservationId)
    .readiness(readyArgs).ok, true);
  // A duplicate reservation written outside the reserve
  // boundary (pre-catalog/bypass state in config B) can
  // neither activate nor pass readiness alongside the
  // owner: both authorities ready is the finding.
  const statePath = join(b.stateRoot,
    "account-group-registry.json");
  const persisted = JSON.parse(
    fs.readFileSync(statePath, "utf8"));
  persisted.reservations["acct-c2"] = {
    reservationId: "reservation-bypass", accountId: "acct-c2",
    groupId: "group-config-b", launchId: "launch-bypass",
    binding, epoch: 1, owner: b.registry.owner,
    state: "reserved", childCreated: false, activated: false,
    attemptId: null, createdAtMs: NOW, heartbeatAtMs: NOW };
  fs.writeFileSync(statePath, `${JSON.stringify(persisted)}\n`);
  assert.equal(b.registry.markChildCreated({
    reservationId: "reservation-bypass", epoch: 1 }).code,
  "binding_reserved");
  assert.equal(b.registry.markActivated({
    reservationId: "reservation-bypass", epoch: 1 }).code,
  "binding_reserved");
  assert.equal(authorityFor(b.registry, binding,
    "reservation-bypass").readiness(readyArgs).code,
  "binding_reserved");
  // Settlement/release of the owner reopens the binding:
  // the catalog claim goes stale with the reservation.
  delete persisted.reservations["acct-c2"];
  fs.writeFileSync(statePath, `${JSON.stringify(persisted)}\n`);
  assert.equal(a.registry.release({
    reservationId: first.reservation.reservationId, epoch: 1,
    exitProof: { verified: true } }).ok, true);
  const next = b.registry.reserve(
    { binding, launchId: "launch-4" });
  assert.equal(next.ok, true);
  assert.equal(next.account.accountId, "acct-c2");
});

test("P1-R2-4/5 catalog boundary holds cross-process",
  async (t) => {
    const fx = fixture(t);
    const binding = `recipient-xproc-${fx.suffix}`;
    const hash = `hash-xproc-${fx.suffix}`;
    const a = fx.mkConfig("config-a", binding, ["acct-x1"]);
    assert.equal(a.registry.recordQuotaSnapshot(
      "group-config-a", snapshot("acct-x1", hash)).ok, true);
    assert.equal(a.registry.reserve(
      { binding, launchId: "launch-x1" }).ok, true);
    // A separate process with a disjoint config (own
    // stateRoot/group/accounts) under the same OS profile
    // hits the same durable catalog: duplicate identity
    // quarantines, and its distinct account still cannot
    // reserve the owned binding.
    const childRoot = join(fx.dir, "config-child");
    const script = `
      import fs from "node:fs";
      import { join } from "node:path";
      import { validateAccountGroups } from ${
        JSON.stringify(srcUrl(
          "owned-runtime/account-groups.mjs"))};
      import { AccountGroupRegistry } from ${
        JSON.stringify(srcUrl(
          "owned-runtime/account-group-registry.mjs"))};
      const root = ${JSON.stringify(childRoot)};
      for (const id of ["acct-y1", "acct-y2"]) {
        fs.mkdirSync(join(root, "accounts", id),
          { recursive: true });
      }
      const groups = validateAccountGroups([{
        groupId: "group-child", label: "child",
        binding: ${JSON.stringify(binding)},
        stateRoot: root, enabled: true,
        accounts: ["acct-y1", "acct-y2"].map((accountId) => ({
          accountId, label: accountId, enabled: true,
          home: join(root, "accounts", accountId) })),
      }]);
      const registry = new AccountGroupRegistry(
        { groups, now: () => ${NOW} }).load();
      const snap = (accountId, hash) => ({ accountId,
        providerIdentityHash: hash, observedAtMs: ${NOW},
        status: "available", remainingPercent: 60,
        windows: [{ windowMinutes: 300,
          remainingPercent: 60 }] });
      const dup = registry.recordQuotaSnapshot(
        "group-child", snap("acct-y1", ${JSON.stringify(hash)}));
      const own = registry.recordQuotaSnapshot("group-child",
        snap("acct-y2", ${JSON.stringify(`hash-y2-${fx.suffix}`)}));
      const reserve = registry.reserve({
        binding: ${JSON.stringify(binding)},
        launchId: "launch-y" });
      console.log(JSON.stringify({
        dup: dup.code, ownOk: own.ok,
        reserveOk: reserve.ok, reserveCode: reserve.code ?? null,
        catalogRoot: registry.machineCatalogRoot }));
    `;
    const child = await new Promise((resolvePromise) => {
      const proc = spawn(process.execPath,
        ["--input-type=module", "-e", script],
        { env: { ...process.env, HOME: fx.profile,
            USERPROFILE: fx.profile } });
      let stdout = ""; let stderr = "";
      proc.stdout.on("data", (d) => { stdout += d; });
      proc.stderr.on("data", (d) => { stderr += d; });
      proc.on("close", (code) =>
        resolvePromise({ code, stdout, stderr }));
    });
    assert.equal(child.code, 0, child.stderr);
    const result = JSON.parse(child.stdout.trim());
    assert.equal(result.dup, "duplicate_provider_identity");
    assert.equal(result.ownOk, true);
    assert.equal(result.reserveOk, false);
    assert.equal(result.reserveCode, "binding_reserved");
    assert.equal(result.catalogRoot,
      a.registry.machineCatalogRoot);
  });

test("binding claim publish-in-flight cannot be stolen", (t) => {
  const fx = fixture(t);
  const binding = `recipient-inflight-${fx.suffix}`;
  const a = fx.mkConfig("config-a", binding, ["acct-p1"]);
  const b = fx.mkConfig("config-b", binding, ["acct-p2"]);
  assert.equal(a.registry.recordQuotaSnapshot(
    "group-config-a",
    snapshot("acct-p1", `hash-p1-${fx.suffix}`)).ok, true);
  assert.equal(b.registry.recordQuotaSnapshot(
    "group-config-b",
    snapshot("acct-p2", `hash-p2-${fx.suffix}`)).ok, true);
  // Simulate config A's catalog claim landing just before
  // its group-state publish: claim present, reservation
  // not yet in A's registry, owner process alive. Config
  // B must not treat the absent reservation as stale and
  // steal the binding in that window.
  const catalogPath = join(
    a.registry.machineCatalogRoot, "catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  catalog.bindings[binding] = {
    binding, reservationId: "reservation-inflight",
    accountId: "acct-p1", groupId: "group-config-a",
    stateRoot: a.stateRoot, launchId: "launch-inflight",
    epoch: 1, claimedAtMs: NOW,
    owner: { ownerId: "other-process", pid: process.pid,
      processStart: null } };
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);
  const stolen = b.registry.reserve(
    { binding, launchId: "launch-steal" });
  assert.equal(stolen.ok, false);
  assert.equal(stolen.code, "binding_reserved");
  // Owner proven dead + reservation never landed: the
  // claim is stale and the binding can be reserved.
  catalog.bindings[binding].owner = {
    ownerId: "gone", pid: 999_999, processStart: "1" };
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalog)}\n`);
  const after = b.registry.reserve(
    { binding, launchId: "launch-after" });
  assert.equal(after.ok, true);
  assert.equal(after.account.accountId, "acct-p2");
});

test("P1-R3-2 same labels/home, nested roots refused", (t) => {
  const fx = fixture(t);
  const hash = `hash-shared-home-${fx.suffix}`;
  const ownerBinding = `recipient-owner-${fx.suffix}`;
  const copyBinding = `recipient-copy-${fx.suffix}`;
  const home = join(fx.dir, "authority-a", "accounts",
    "acct-shared");
  // Same group/account/home in three configs whose
  // stateRoots all contain the home: the owner root, an
  // ancestor root with a changed binding, and a root
  // nested inside the owner's root with the same binding.
  const mkShared = (stateRoot, binding) => {
    fs.mkdirSync(home, { recursive: true });
    const groups = validateAccountGroups([{
      groupId: "group-shared", label: "shared", binding,
      stateRoot, enabled: true,
      accounts: [{ accountId: "acct-shared",
        label: "acct-shared", enabled: true, home }],
    }]);
    const registry = new AccountGroupRegistry(
      { groups, now: () => NOW }).load();
    return { registry, stateRoot };
  };
  const owner = mkShared(join(fx.dir, "authority-a"),
    ownerBinding);
  const outer = mkShared(fx.dir, copyBinding);
  const inner = mkShared(
    join(fx.dir, "authority-a", "accounts"), ownerBinding);
  // Exact same owner tuple refreshes freely.
  assert.equal(owner.registry.recordQuotaSnapshot(
    "group-shared", snapshot("acct-shared", hash)).ok, true);
  assert.equal(owner.registry.recordQuotaSnapshot(
    "group-shared", snapshot("acct-shared", hash)).ok, true);
  // Copied configs are foreign owners despite identical
  // labels/home/provider: record, select and reserve all
  // refuse duplicate_home, never a label-only refresh.
  for (const copy of [outer, inner]) {
    const dup = copy.registry.recordQuotaSnapshot(
      "group-shared", snapshot("acct-shared", hash, 90));
    assert.equal(dup.ok, false);
    assert.equal(dup.code, "duplicate_home");
    assert.equal(dup.status, "quarantined");
  }
  assert.equal(outer.registry.selectForBinding(
    copyBinding).code, "duplicate_home");
  assert.equal(outer.registry.reserve(
    { binding: copyBinding, launchId: "launch-copy" }).code,
  "duplicate_home");
  assert.equal(inner.registry.reserve(
    { binding: ownerBinding, launchId: "launch-inner" }).code,
  "duplicate_home");
  // The exact owner reserves, activates and readies.
  const reserved = owner.registry.reserve(
    { binding: ownerBinding, launchId: "launch-owner" });
  assert.equal(reserved.ok, true);
  assert.equal(owner.registry.markChildCreated({
    reservationId: reserved.reservation.reservationId,
    epoch: 1 }).ok, true);
  assert.equal(owner.registry.markActivated({
    reservationId: reserved.reservation.reservationId,
    epoch: 1 }).ok, true);
  assert.equal(authorityFor(owner.registry, ownerBinding,
    reserved.reservation.reservationId)
    .readiness(readyArgs).ok, true);
  // Copied registry state (ready status + a reservation
  // written outside the reserve boundary) still cannot
  // activate or pass readiness alongside the owner, under
  // either the nested root or the changed binding.
  const injectCopy = (copy, binding, reservationId) => {
    const statePath = join(copy.stateRoot,
      "account-group-registry.json");
    const persisted = JSON.parse(
      fs.readFileSync(statePath, "utf8"));
    persisted.accounts["acct-shared"].status = "ready";
    delete persisted.accounts["acct-shared"].quarantineReason;
    persisted.reservations["acct-shared"] = {
      reservationId, accountId: "acct-shared",
      groupId: "group-shared", launchId: "launch-copy",
      binding, epoch: 1, owner: copy.registry.owner,
      state: "reserved", childCreated: false,
      activated: false, attemptId: null,
      createdAtMs: NOW, heartbeatAtMs: NOW };
    fs.writeFileSync(statePath, `${JSON.stringify(persisted)}\n`);
  };
  injectCopy(inner, ownerBinding, "reservation-copy-inner");
  injectCopy(outer, copyBinding, "reservation-copy-outer");
  assert.equal(inner.registry.markActivated({
    reservationId: "reservation-copy-inner", epoch: 1 }).code,
  "duplicate_home");
  assert.equal(authorityFor(inner.registry, ownerBinding,
    "reservation-copy-inner").readiness(readyArgs).code,
  "duplicate_home");
  assert.equal(authorityFor(outer.registry, copyBinding,
    "reservation-copy-outer").readiness(readyArgs).code,
  "duplicate_home");
  // Foreign attempts never stole the claim: the exact
  // owner still refreshes and readies, and the durable
  // catalog tuple still names the owner's root/binding.
  assert.equal(owner.registry.recordQuotaSnapshot(
    "group-shared", snapshot("acct-shared", hash)).ok, true);
  assert.equal(authorityFor(owner.registry, ownerBinding,
    reserved.reservation.reservationId)
    .readiness(readyArgs).ok, true);
  const catalog = JSON.parse(fs.readFileSync(join(
    owner.registry.machineCatalogRoot, "catalog.json"),
  "utf8"));
  assert.equal(catalog.identities[hash].stateRoot,
    owner.stateRoot);
  assert.equal(catalog.identities[hash].binding,
    ownerBinding);
  assert.equal(catalog.identities[hash]
    .canonicalStateRootKey, fs.realpathSync(owner.stateRoot));
  assert.equal(catalog.bindings[ownerBinding].reservationId,
    reserved.reservation.reservationId);
});
