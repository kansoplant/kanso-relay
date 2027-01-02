// PR #136 slice B findings P1-3/P1-4/P2-8: duplicate
// provider identity / canonical home refused atomically at
// the registry boundary, durable lock + latest-revision
// transactions for registry and CLI commits, exact-owner
// reconciliation, and CLI status over registry-written
// quota snapshots (windows array). Simulated only: temp
// dirs, fake hashes, child processes that only touch the
// temp state. No login, no auth.json, no real account.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateAccountGroups }
  from "../../src/owned-runtime/account-groups.mjs";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { refreshGroupQuota }
  from "../../src/owned-runtime/quota-observation.mjs";
import { createAccountCli }
  from "../../src/owned-runtime/account-cli.mjs";
import { createAccountCliStore }
  from "../../src/owned-runtime/account-cli-store.mjs";
import {
  acquireStateLock, currentOwner,
} from "../../src/owned-runtime/account-state-lock.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { SIM_POLICY } from "./simulated-child.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const NOW = 1_800_000_000_000;
const RECIPIENT = "11111111-1111-4111-8111-111111111111";
const env = { KANSO_RELAY_AGENT_TOKEN: "sim-agent-token-0001",
  KANSO_RELAY_NODE_TOKEN: "sim-node-token-0001" };
const srcUrl = (rel) => pathToFileURL(fileURLToPath(
  new URL(`../../src/${rel}`, import.meta.url))).href;

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "acct-conc-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  isolateMachineCatalog(t);
  const mk = (groupId, binding, accounts) => {
    const stateRoot = join(dir, groupId);
    for (const a of accounts) {
      fs.mkdirSync(join(stateRoot, "accounts", a),
        { recursive: true });
    }
    return { groupId, label: groupId, binding, stateRoot,
      enabled: true,
      accounts: accounts.map((accountId) => ({
        accountId, label: accountId, enabled: true,
        home: join(stateRoot, "accounts", accountId) })) };
  };
  const rawGroups = [
    mk("group-a", RECIPIENT, ["acct-a1", "acct-a2"]),
    mk("group-b", "relay-b", ["acct-b1"]),
  ];
  const groups = validateAccountGroups(rawGroups);
  const raw = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example", recipientAgentId: RECIPIENT,
    ownedRuntime: {
      version: 2, stateRoot: join(dir, "state"),
      nodeId: "22222222-2222-4222-8222-222222222222",
      accountId: "acct-a1", accountGroups: rawGroups,
      homeIdentity: "vol1:file42",
      accountHomeIdentity: "acct-home-a1", homeRef: "codex-home-a",
      workspaceRef: "side-project", homeBareName: ".codex-a1",
      codexHome: rawGroups[0].accounts[0].home,
      cwd: dir, executable: "/sim/codex", model: "model-a",
      allowedModels: ["model-a"], policy: SIM_POLICY,
      providerVersionPin: "codex-1.2.3+sha256:abc",
      approveOutstandingCheckWrite: false,
    },
  };
  const configPath = join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2),
    { mode: 0o600 });
  const registry = () => new AccountGroupRegistry(
    { groups, now: () => NOW }).load();
  const cli = () => {
    const cfg = validateRelayConfig(
      JSON.parse(fs.readFileSync(configPath, "utf8")), env);
    const store = createAccountCliStore(
      { cfg, configPath, env });
    return { store,
      cli: createAccountCli({ store, now: () => NOW }) };
  };
  return { dir, groups, rawGroups, configPath, registry, cli };
}

const snapshot = (accountId, hash, over = {}) => ({
  accountId, providerIdentityHash: hash, observedAtMs: NOW,
  status: "available", remainingPercent: 60,
  windows: [{ windowMinutes: 300, remainingPercent: 60 },
    { windowMinutes: 10080, remainingPercent: 60 }],
  ...over,
});
const stateOf = (fx, i) => JSON.parse(fs.readFileSync(
  join(fx.groups[i].stateRoot, "account-group-registry.json"),
  "utf8"));

function runChild(script, childEnv = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath,
      ["--input-type=module", "-e", script],
      { env: { ...process.env, ...childEnv } });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) =>
      resolvePromise({ code, stdout, stderr }));
  });
}

test("P1-3 duplicate identity across groups refused atomically", (t) => {
  const fx = fixture(t);
  const reg1 = fx.registry();
  const reg2 = fx.registry(); // independent reader, stale state
  const hash = "hash-shared-identity";
  assert.equal(reg1.recordQuotaSnapshot("group-a",
    snapshot("acct-a1", hash)).ok, true);
  // Same observed identity in group B via the production
  // write path: refused + quarantined, never selectable.
  const dup = reg2.recordQuotaSnapshot("group-b",
    snapshot("acct-b1", hash));
  assert.equal(dup.ok, false);
  assert.equal(dup.code, "duplicate_provider_identity");
  assert.equal(dup.status, "quarantined");
  assert.equal(reg2.selectForBinding("relay-b").ok, false);
  assert.equal(reg2.selectForBinding(RECIPIENT)
    .account.accountId, "acct-a1");
  assert.equal(stateOf(fx, 1).accounts["acct-b1"]
    .providerIdentityHash, undefined);
  // Login identity change inside the first home quarantines.
  const changed = reg1.recordQuotaSnapshot("group-a",
    snapshot("acct-a1", "hash-someone-else"));
  assert.equal(changed.code, "provider_identity_mismatch");
  assert.equal(reg1.status()[0].accounts[0].status, "quarantined");
});

test("P1-3 refreshGroupQuota excludes duplicate identity", async (t) => {
  const fx = fixture(t);
  const registry = fx.registry();
  const probe = async (account) =>
    snapshot(account.accountId, "hash-one-login");
  const snapshots = await refreshGroupQuota(
    { registry, group: fx.groups[0], probe });
  // First account registers the identity, second is refused
  // and its snapshot never reaches selection.
  assert.equal(snapshots.size, 1);
  const status = registry.status()[0].accounts;
  assert.deepEqual(status.map((a) => a.status).sort(),
    ["quarantined", "ready"]);
  const selected = registry.selectForBinding(RECIPIENT,
    { snapshots });
  assert.equal(selected.ok, true);
  assert.equal(status.find(
    (a) => a.accountId === selected.account.accountId).status,
  "ready");
});

test("P1-3 home mismatch and duplicate home quarantine", (t) => {
  const fx = fixture(t);
  const registry = fx.registry();
  const mismatch = registry.recordQuotaSnapshot("group-a",
    snapshot("acct-a1", "hash-a1",
      { canonicalHomeKey: join(fx.dir, "elsewhere") }));
  assert.equal(mismatch.code, "account_home_mismatch");
  assert.equal(registry.status()[0].accounts[0].status,
    "quarantined");
  // Unvalidated construction sharing one home across groups:
  // the registry boundary still refuses the duplicate.
  const sharedHome = fx.groups[0].accounts[1].home;
  const dupGroups = [
    fx.groups[0],
    { ...fx.groups[1], accounts: [{ accountId: "acct-b9",
      label: "b9", enabled: true, home: sharedHome }] },
  ];
  const dupRegistry = new AccountGroupRegistry(
    { groups: dupGroups, now: () => NOW }).load();
  const dup = dupRegistry.recordQuotaSnapshot("group-b",
    snapshot("acct-b9", "hash-b9"));
  assert.equal(dup.code, "duplicate_home");
  assert.equal(dupRegistry.selectForBinding("relay-b").ok, false);
});

test("P1-4A two readers reserve same binding, no overwrite", (t) => {
  const fx = fixture(t);
  const reg1 = fx.registry();
  const reg2 = fx.registry();
  reg1.recordQuotaSnapshot("group-a", snapshot("acct-a1", "h-a1"));
  reg1.recordQuotaSnapshot("group-a", snapshot("acct-a2", "h-a2"));
  const first = reg1.reserve(
    { binding: RECIPIENT, launchId: "launch-1" });
  const second = reg2.reserve(
    { binding: RECIPIENT, launchId: "launch-2" });
  assert.equal(first.ok, true);
  // One live launch per binding: the second reader refuses
  // instead of reserving the other account for the same
  // binding, and the first reservation is not overwritten.
  assert.equal(second.ok, false);
  assert.equal(second.code, "binding_reserved");
  const reservations = stateOf(fx, 0).reservations;
  assert.deepEqual(Object.keys(reservations),
    [first.account.accountId]);
  assert.equal(
    reservations[first.account.accountId].reservationId,
    first.reservation.reservationId);
  assert.equal(reg2.reserve(
    { binding: RECIPIENT, launchId: "launch-3" }).ok, false);
  // Single-account group: second reader refuses, first intact.
  reg1.recordQuotaSnapshot("group-b", snapshot("acct-b1", "h-b1"));
  const bFirst = reg1.reserve(
    { binding: "relay-b", launchId: "launch-b1" });
  assert.equal(bFirst.ok, true);
  assert.equal(reg2.reserve(
    { binding: "relay-b", launchId: "launch-b2" }).ok, false);
  assert.equal(stateOf(fx, 1).reservations["acct-b1"]
    .reservationId, bFirst.reservation.reservationId);
});

test("P1-4C live owner untouched; dead owner reconciled", async (t) => {
  const fx = fixture(t);
  const reg1 = fx.registry();
  reg1.recordQuotaSnapshot("group-b", snapshot("acct-b1", "h-b1"));
  const reserved = reg1.reserve(
    { binding: "relay-b", launchId: "launch-b1" });
  assert.equal(reserved.ok, true);
  const stateBBefore = fs.readFileSync(join(
    fx.groups[1].stateRoot, "account-group-registry.json"), "utf8");
  // Second load + work in the other group: group B's live
  // reservation is neither quarantined nor rewritten.
  const reg2 = fx.registry();
  reg2.recordQuotaSnapshot("group-a", snapshot("acct-a1", "h-a1"));
  assert.equal(reg2.reserve(
    { binding: RECIPIENT, launchId: "launch-a1" }).ok, true);
  assert.equal(fs.readFileSync(join(fx.groups[1].stateRoot,
    "account-group-registry.json"), "utf8"), stateBBefore);
  assert.equal(reg2.status()[1].accounts[0].status, "ready");
  assert.equal(reg2.barrierBlocker("relay-b"), null);

  // Real crash: a child reserves acct-a2's group then dies.
  // Its binding/account differ from the live fixture above:
  // machine-scoped ownership (P1-R2-4/5) would otherwise
  // refuse the child for the still-live first reservation.
  const fx2 = fixture(t);
  const crashGroups = fx2.groups.map((g) =>
    g.groupId === "group-a" ? { ...g, binding: "relay-crash" } : g);
  const script = `
    import { AccountGroupRegistry } from ${
      JSON.stringify(srcUrl("owned-runtime/account-group-registry.mjs"))};
    const groups = JSON.parse(process.env.GROUPS_JSON);
    const registry = new AccountGroupRegistry(
      { groups, now: () => ${NOW} }).load();
    registry.recordQuotaSnapshot("group-a", {
      accountId: "acct-a2", providerIdentityHash: "h-a2",
      observedAtMs: ${NOW}, status: "available",
      remainingPercent: 60,
      windows: [{ windowMinutes: 300, remainingPercent: 60 }] });
    const r = registry.reserve(
      { binding: "relay-crash", launchId: "launch-crash" });
    console.log(JSON.stringify(
      { ok: r.ok, accountId: r.account?.accountId }));
  `;
  const child = await runChild(script,
    { GROUPS_JSON: JSON.stringify(crashGroups) });
  assert.equal(child.code, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).ok, true);
  // Owner process is dead: load quarantines + barriers,
  // never adopts; settlement clears the barrier.
  const recovered = fx2.registry();
  const account = recovered.status()[0].accounts
    .find((a) => a.accountId === "acct-a2");
  assert.equal(account.status, "quarantined");
  assert.equal(account.reserved, true);
  assert.equal(recovered.barrierBlocker("relay-crash"),
    "reconciliation_barrier");
  // Bare receipt never settles (P1-2); the process-only
  // crash attempt settles on exact identity + exit proof.
  assert.equal(recovered.settleBarrier("relay-crash", {
    launchId: "launch-crash", receipt: "ack-1" }).ok, false);
  assert.equal(recovered.settleBarrier("relay-crash", {
    attemptId: "process:launch-crash",
    launchId: "launch-crash", accountId: "acct-a2", epoch: 1,
    exitProof: { verified: true } }).ok, true);
  assert.equal(recovered.barrierBlocker("relay-crash"), null);
});

test("P1-4C orphan probe lock: live fenced, dead reconciled", async (t) => {
  const fx = fixture(t);
  const lockPath = join(fx.groups[0].stateRoot,
    "reservations", "acct-a1.lock");
  fs.mkdirSync(join(fx.groups[0].stateRoot, "reservations"),
    { recursive: true });
  fs.writeFileSync(lockPath, `${JSON.stringify({
    probe: true, accountId: "acct-a1",
    owner: currentOwner(null) })}\n`);
  const registry = fx.registry();
  assert.equal(registry.status()[0].accounts[0].status,
    "login_required");
  assert.equal(registry.status()[0].accounts[0].reserved, false);
  // Dead probe owner: exact proof, quarantine + barrier.
  const dead = await runChild("process.exit(0)");
  assert.equal(dead.code, 0);
  fs.writeFileSync(lockPath, `${JSON.stringify({
    probe: true, accountId: "acct-a1",
    owner: { ownerId: "gone", pid: 999_999,
      processStart: "1" } })}\n`);
  const recovered = fx.registry();
  assert.equal(recovered.status()[0].accounts[0].status,
    "quarantined");
  assert.equal(recovered.barrierBlocker(RECIPIENT),
    "reconciliation_barrier");
});

test("P1-4 state lock: dead owner broken, live owner waits", (t) => {
  const fx = fixture(t);
  const lockPath = join(fx.dir, "probe.lock");
  fs.writeFileSync(lockPath, `${JSON.stringify({
    ownerId: "dead", pid: 999_999, processStart: "1",
    token: "dead-token" })}\n`);
  const release = acquireStateLock(lockPath, { timeoutMs: 1000 });
  release();
  assert.equal(fs.existsSync(lockPath), false);
  fs.writeFileSync(lockPath, `${JSON.stringify({
    ...currentOwner("live"), token: "live-token" })}\n`);
  assert.throws(
    () => acquireStateLock(lockPath, { timeoutMs: 120 }),
    /account_state_lock_timeout/);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token,
    "live-token");
});

test("P1-3 cross-process duplicate identity: exactly one wins",
  async (t) => {
    const fx = fixture(t);
    const script = (groupId, accountId) => `
      import { AccountGroupRegistry } from ${JSON.stringify(
        srcUrl("owned-runtime/account-group-registry.mjs"))};
      const groups = JSON.parse(process.env.GROUPS_JSON);
      const registry = new AccountGroupRegistry(
        { groups, now: () => ${NOW} }).load();
      const r = registry.recordQuotaSnapshot(
        ${JSON.stringify(groupId)}, {
          accountId: ${JSON.stringify(accountId)},
          providerIdentityHash: "hash-cross-process",
          observedAtMs: ${NOW}, status: "available",
          remainingPercent: 60,
          windows: [{ windowMinutes: 300,
            remainingPercent: 60 }] });
      console.log(JSON.stringify(r));
    `;
    const [a, b] = await Promise.all([
      runChild(script("group-a", "acct-a1"),
        { GROUPS_JSON: JSON.stringify(fx.groups) }),
      runChild(script("group-b", "acct-b1"),
        { GROUPS_JSON: JSON.stringify(fx.groups) }),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const results = [JSON.parse(a.stdout), JSON.parse(b.stdout)];
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.equal(results.find((r) => !r.ok).code,
      "duplicate_provider_identity");
  });

test("P1-4B parallel CLI commits keep both group edits", async (t) => {
  const fx = fixture(t);
  const one = fx.cli();
  const two = fx.cli();
  await Promise.all([
    one.store.commit((draft) => {
      draft.groups[0].accounts
        .find((a) => a.accountId === "acct-a2").enabled = false;
    }),
    two.store.commit((draft) => {
      draft.groups[1].accounts[0].enabled = false;
    }),
  ]);
  const committed = JSON.parse(
    fs.readFileSync(fx.configPath, "utf8"));
  const groups = committed.ownedRuntime.accountGroups;
  assert.equal(groups[0].accounts
    .find((a) => a.accountId === "acct-a2").enabled, false);
  assert.equal(groups[1].accounts[0].enabled, false);
});

test("P1-4B cross-process CLI commits serialize on config lock",
  async (t) => {
    const fx = fixture(t);
    const script = (accountId) => `
      import { createAccountCliStore } from ${JSON.stringify(
        srcUrl("owned-runtime/account-cli-store.mjs"))};
      import { validateRelayConfig } from ${JSON.stringify(
        srcUrl("relay/config.mjs"))};
      import fs from "node:fs";
      const env = ${JSON.stringify(env)};
      const configPath = ${JSON.stringify(fx.configPath)};
      const cfg = validateRelayConfig(JSON.parse(
        fs.readFileSync(configPath, "utf8")), env);
      const store = createAccountCliStore({ cfg, configPath, env });
      await store.commit((draft) => {
        for (const g of draft.groups) {
          const a = g.accounts.find(
            (x) => x.accountId === ${JSON.stringify(accountId)});
          if (a) a.enabled = false;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),
          0, 0, 300);
      });
      console.log("committed");
    `;
    const [a, b] = await Promise.all([
      runChild(script("acct-a2")), runChild(script("acct-b1"))]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    const groups = JSON.parse(fs.readFileSync(fx.configPath, "utf8"))
      .ownedRuntime.accountGroups;
    assert.equal(groups[0].accounts
      .find((x) => x.accountId === "acct-a2").enabled, false);
    assert.equal(groups[1].accounts[0].enabled, false);
  });

test("P1-4 remove cannot race reservation; claim released",
  async (t) => {
    const fx = fixture(t);
    const registry = fx.registry();
    registry.recordQuotaSnapshot("group-b",
      snapshot("acct-b1", "hash-b1-identity"));
    const reserved = registry.reserve(
      { binding: "relay-b", launchId: "launch-b1" });
    assert.equal(reserved.ok, true);
    const { cli } = fx.cli();
    const refused = await cli.run(
      ["account", "remove", "--account", "acct-b1"]);
    assert.equal(refused.exitCode, 1);
    assert.equal(refused.stderr, "account_in_use");
    assert.ok(fs.existsSync(fx.groups[1].accounts[0].home));
    // Release, then remove archives and clears the identity
    // claim so the same login may register in group A.
    assert.equal(registry.release({
      reservationId: reserved.reservation.reservationId,
      epoch: reserved.reservation.epoch,
      exitProof: { childCreated: false } }).ok, true);
    const removed = await cli.run(
      ["account", "remove", "--account", "acct-b1"]);
    assert.equal(removed.exitCode, 0, removed.stderr);
    assert.match(removed.stdout, /archived=/);
    assert.equal(stateOf(fx, 1).accounts["acct-b1"], undefined);
    assert.equal(registry.recordQuotaSnapshot("group-a",
      snapshot("acct-a1", "hash-b1-identity")).ok, true);
  });

test("P2-8 CLI status/disable/remove over registry snapshot",
  async (t) => {
    const fx = fixture(t);
    const registry = fx.registry();
    const hash = "a".repeat(64);
    registry.recordQuotaSnapshot("group-a",
      snapshot("acct-a1", hash));
    registry.recordQuotaSnapshot("group-a",
      snapshot("acct-a2", "b".repeat(64)));
    const { cli } = fx.cli();
    // Registry-written snapshot (windows array) must not
    // crash any CLI command; status stays redacted.
    const status = await cli.run(["status", "--json"]);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.ok(!status.stdout.includes(hash));
    const view = JSON.parse(status.stdout).groups[0].accounts[0];
    assert.equal(view.identity, "id:aaaaaaaa");
    assert.equal(view.claimableQuota, true);
    assert.equal(view.status, "ready");
    // Active reservation: remove refuses, disable fences.
    const reserved = registry.reserve(
      { binding: RECIPIENT, launchId: "launch-1" });
    assert.equal(reserved.ok, true);
    const activeId = reserved.account.accountId;
    const removeActive = await cli.run(
      ["account", "remove", "--account", activeId]);
    assert.equal(removeActive.stderr, "account_in_use");
    const disabled = await cli.run(
      ["account", "disable", "--account", activeId]);
    assert.equal(disabled.exitCode, 0, disabled.stderr);
    const disabledGroups = validateAccountGroups(
      JSON.parse(fs.readFileSync(fx.configPath, "utf8"))
        .ownedRuntime.accountGroups);
    registry.refreshGroups(disabledGroups);
    assert.equal(registry.heartbeat({
      reservationId: reserved.reservation.reservationId,
      epoch: reserved.reservation.epoch,
    }).code, "account_disabled");
    // Unresolved: remove and enable both refuse.
    registry.markUnresolved({
      reservationId: reserved.reservation.reservationId,
      reason: "in_doubt" });
    const removeUnresolved = await cli.run(
      ["account", "remove", "--account", activeId]);
    assert.equal(removeUnresolved.stderr, "account_in_use");
    const enable = await cli.run(
      ["account", "enable", "--account", activeId]);
    assert.equal(enable.stderr, "account_quarantined");
    const after = await cli.run(["status", "--json"]);
    assert.equal(after.exitCode, 0, after.stderr);
    const afterView = JSON.parse(after.stdout).groups[0].accounts
      .find((a) => a.accountId === activeId);
    assert.equal(afterView.unresolved, true);
    assert.equal(afterView.status, "disabled");
  });

test("P1-4B parallel account add in two groups both kept",
  async (t) => {
    const fx = fixture(t);
    const one = fx.cli();
    const two = fx.cli();
    const [a, b] = await Promise.all([
      one.cli.run(["account", "add", "--group", "group-a",
        "--label", "Extra A"]),
      two.cli.run(["account", "add", "--group", "group-b",
        "--label", "Extra B"]),
    ]);
    assert.equal(a.exitCode, 0, a.stderr);
    assert.equal(b.exitCode, 0, b.stderr);
    const groups = JSON.parse(fs.readFileSync(fx.configPath, "utf8"))
      .ownedRuntime.accountGroups;
    assert.equal(groups[0].accounts.length, 3);
    assert.equal(groups[1].accounts.length, 2);
    validateRelayConfig(
      JSON.parse(fs.readFileSync(fx.configPath, "utf8")), env);
  });
