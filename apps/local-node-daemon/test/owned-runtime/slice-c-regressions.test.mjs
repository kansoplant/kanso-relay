// Slice C regressions (PR #136 P1-2/P1-5/P1-6): delivery
// uncertainty -> durable binding barrier -> restart +
// replacement only after canonical reconciliation or
// conditional handoff; CLI disable consumed by the running
// runtime incl. held approval; selected second account
// facts through finalization. Simulated only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { createReservationClient }
  from "../../src/owned-runtime/reservation-client.mjs";
import { validateAccountGroups }
  from "../../src/owned-runtime/account-groups.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";
import { makeSupervisor, makeConnection, makeClock, makeLeaseClient,
  requested as harnessRequested }
  from "../runtime/harness.mjs";

const NOW = 1_800_000_000_000;
const BINDING = "agent-1";

function barrierFixture(t, { percents = { "acct-1": 80, "acct-2": 70 } } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "slice-c-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  isolateMachineCatalog(t);
  const groupRoot = join(dir, "group");
  const homes = {};
  for (const id of ["acct-1", "acct-2"]) {
    homes[id] = join(groupRoot, "accounts", id);
    fs.mkdirSync(homes[id], { recursive: true });
  }
  const groups = validateAccountGroups([{
    groupId: "grp-1", binding: BINDING, stateRoot: groupRoot,
    enabled: true,
    accounts: ["acct-1", "acct-2"].map((accountId) => ({
      accountId, label: accountId, home: homes[accountId],
      enabled: true })),
  }]);
  const declared = {
    accountId: "acct-1", codexHome: homes["acct-1"],
    homeIdentity: "home-hash-1",
    accountHomeIdentity: "acct-home-1",
    homeRef: "home-a", homeBareName: ".codex-1",
    rolloutPath: null,
  };
  const requested = {
    ...harnessRequested(), codexHome: homes["acct-1"],
    accountGroups: [{ groupId: "grp-1", binding: BINDING,
      accounts: ["acct-1", "acct-2"].map((accountId) => ({
        accountId, home: homes[accountId] })) }],
  };
  const probe = async ({ accountId }) => ({
    accountId, providerIdentityHash: `hash-${accountId}`,
    observedAtMs: NOW, status: "available",
    remainingPercent: percents[accountId],
    windows: [{ windowMinutes: 300,
      remainingPercent: percents[accountId] },
    { windowMinutes: 10080,
      remainingPercent: percents[accountId] }],
  });
  probe.qualified = true;
  const makeRegistry = () => new AccountGroupRegistry({
    groups, now: () => NOW,
    verifyReconciliationReceipt: (receipt) =>
      receipt.receiptId === "canonical-1",
    verifyHandoffApproval: (approval) =>
      approval.approvalId === "approval-1",
  }).load();
  const makeClient = (registry) => createReservationClient({
    registry, binding: BINDING, probe, now: () => NOW,
    claimable: true, declaredHomeFacts: declared,
  });
  return { dir, groupRoot, homes, groups, declared, requested,
    probe, makeRegistry, makeClient, percents };
}

test("P1-2: in_doubt barrier survives retire+restart; replacement only after handoff", async (t) => {
  const fx = barrierFixture(t);
  const registry = fx.makeRegistry();
  const client = fx.makeClient(registry);
  const connection = makeConnection({
    turnStart: async () => {
      const e = new Error("transport_lost");
      e.code = "transport_lost";
      throw e;
    },
  });
  const first = makeSupervisor({
    clock: makeClock(NOW), leaseClient: client, connection,
    quotaProvider: () => ({
      status: "available", percent: 80,
      leaseId: client.current.reservation.reservationId,
      accountId: "acct-1", observedAtMs: NOW,
      validUntilMs: NOW + 90_000 }),
  });
  const status = await first.supervisor.launch(fx.requested);
  assert.equal(status.state, "active");
  assert.equal(status.selected.accountId, "acct-1");
  const launchId = status.launchId;
  const epoch = status.selected.epoch;

  const delivered = await first.supervisor.deliver({
    text: "simulated", validUntilMs: NOW + 60_000, attemptId: "attempt-1" });
  assert.equal(delivered.ok, false,
    JSON.stringify({ delivered,
      blocker: first.supervisor.claimBlocker() }));
  assert.equal(delivered.attemptId, "attempt-1",
    JSON.stringify(delivered));
  const block = first.supervisor.record.deliveryBlock;
  assert.equal(block.attemptId, "attempt-1");
  assert.equal(block.launchId, launchId);
  assert.equal(block.accountId, "acct-1");
  assert.equal(block.epoch, epoch);
  assert.equal(block.barrierRaised, true);
  let barrier = registry.barrierFor(BINDING);
  assert.equal(barrier.state, "unresolved");
  assert.equal(barrier.attempts.length, 1);
  assert.equal(barrier.attempts[0].kind, "delivery");
  assert.equal(barrier.attempts[0].processOwnership, "held");
  assert.notEqual(first.supervisor.claimBlocker(), null);

  // Settlement shortcuts never delete ownership (P1-2):
  // bare receipt, omitted attempt, wrong epoch, and a
  // structured receipt without exit proof while the child
  // may live all refuse; reservation + lock retained.
  const exact = { attemptId: "attempt-1", launchId,
    accountId: "acct-1", epoch };
  const receipt = { kind: "canonical_reconciliation",
    receiptId: "canonical-1", authority: "relay",
    binding: BINDING, ...exact, outcome: "acknowledged" };
  assert.equal(client.settleBarrier(
    { ...exact, receipt: "ack-1" }).ok, false);
  assert.equal(client.settleBarrier(
    { launchId, accountId: "acct-1", epoch, receipt }).ok, false);
  assert.equal(client.settleBarrier(
    { ...exact, epoch: epoch + 9, receipt }).ok, false);
  const noExit = client.settleBarrier({ ...exact, receipt });
  assert.equal(noExit.ok, false);
  assert.equal(noExit.code, "reconciliation_exit_unproven");
  assert.ok(client.current);
  assert.ok(registry.reservationById(
    client.current.reservation.reservationId));

  // Retire: verified exit releases process ownership only.
  const retired = await first.supervisor.retire("test_retire");
  assert.equal(retired.ok, false);
  assert.equal(retired.code, "delivery_reconciliation_pending");
  assert.equal(first.supervisor.record.state, "unresolved");
  assert.equal(
    first.supervisor.record.settlement.processOwnershipReleased,
    true);
  assert.equal(
    first.supervisor.record.settlement.reservationReleased, true);
  barrier = registry.barrierFor(BINDING);
  assert.equal(barrier.attempts[0].processOwnership, "released");
  assert.equal(registry.barrierBlocker(BINDING),
    "reconciliation_barrier");
  const acct1 = registry.status()[0].accounts
    .find((a) => a.accountId === "acct-1");
  assert.equal(acct1.status, "quarantined");

  // Restart: fresh registry + supervisor over the same
  // durable state; acct-2 must not launch ACTIVE/claimable
  // before settlement/handoff.
  const registry2 = fx.makeRegistry();
  const client2 = fx.makeClient(registry2);
  fs.writeFileSync(join(first.dir, "supervisor.lock"),
    JSON.stringify({ pid: 999999, token: "stale" }));
  const second = makeSupervisor({
    clock: makeClock(NOW), dir: first.dir,
    leaseClient: client2,
    quotaProvider: () => null,
  });
  const report = await second.supervisor.recover(
    { priorSupervisorDead: true });
  assert.equal(report.ok, false);
  await assert.rejects(
    second.supervisor.launch(fx.requested),
    /runtime_prior_launch_unresolved|reconciliation_barrier/);
  assert.equal(client2.current, null);

  // Conditional handoff: exact old attempt, replacement
  // acct-2 at its exact next epoch, verified approval.
  const toEpoch = registry2.nextEpoch("grp-1", "acct-2");
  const approval = { kind: "conditional_handoff",
    approvalId: "approval-1", binding: BINDING, ...exact,
    toAccountId: "acct-2", toLaunchId: null, toEpoch,
    approvedBy: "hanah" };
  const handoff = client2.approveHandoff({ ...exact,
    toAccountId: "acct-2", toLaunchId: null, toEpoch,
    reason: "in-doubt attempt quarantined, new work only",
    approvedBy: "hanah", approval });
  assert.equal(handoff.ok, true, JSON.stringify(handoff));

  // Replacement launch claims the handoff atomically and
  // reaches ACTIVE on acct-2; old attempt not replayed.
  const third = second;
  const status3 = await third.supervisor.launch(fx.requested);
  assert.equal(status3.state, "active");
  assert.equal(status3.selected.accountId, "acct-2");
  assert.equal(status3.selected.epoch, toEpoch);
  barrier = registry2.barrierFor(BINDING);
  assert.equal(barrier.state, "handoff_claimed");
  assert.equal(barrier.handoff.claimedLaunchId, status3.launchId);
  assert.equal(registry2.barrierBlocker(BINDING, {
    accountId: "acct-2", launchId: status3.launchId,
    epoch: toEpoch }), null);
  assert.equal(registry2.barrierBlocker(BINDING, {
    accountId: "acct-1", launchId, epoch }),
    "reconciliation_barrier");
  // Prior record settled as handoff-quarantined, not clean.
  const prior = second.registry.listLaunches()
    .find((r) => r.launchId === launchId);
  assert.equal(prior.settlement.deliveryDisposition.kind,
    "handoff_quarantined");
  await third.supervisor.retire("done");
});

test("P1-2: canonical receipt settles exact attempt after exit", async (t) => {
  const fx = barrierFixture(t);
  const registry = fx.makeRegistry();
  const client = fx.makeClient(registry);
  const connection = makeConnection({
    turnStart: async () => { throw new Error("lost"); },
  });
  const first = makeSupervisor({
    clock: makeClock(NOW), leaseClient: client, connection,
    quotaProvider: () => ({
      status: "available", percent: 80,
      leaseId: client.current.reservation.reservationId,
      accountId: "acct-1", observedAtMs: NOW,
      validUntilMs: NOW + 90_000 }),
  });
  const status = await first.supervisor.launch(fx.requested);
  await first.supervisor.deliver({
    text: "simulated", validUntilMs: NOW + 60_000, attemptId: "attempt-9" });
  const retired = await first.supervisor.retire("test_retire");
  assert.equal(retired.ok, false);
  const exact = { attemptId: "attempt-9",
    launchId: status.launchId, accountId: "acct-1",
    epoch: status.selected.epoch };
  const receipt = { kind: "canonical_reconciliation",
    receiptId: "canonical-1", authority: "relay",
    binding: BINDING, ...exact, outcome: "settled" };
  // Retry settlement with the canonical receipt closes the
  // record as reconciled; barrier clears, account restored
  // from its quota snapshot (never assumed ready).
  const settled = await first.supervisor.retire("reconcile",
    { deliveryReceipt: receipt });
  assert.equal(settled.ok, true, JSON.stringify(settled));
  assert.equal(first.supervisor.record.state, "closed");
  assert.equal(
    first.supervisor.record.settlement.deliveryDisposition.kind,
    "reconciled");
  assert.equal(registry.barrierFor(BINDING), null);
  assert.equal(registry.barrierBlocker(BINDING), null);
  const tombstone = registry.settledAttempt(BINDING, "attempt-9");
  assert.equal(tombstone.receiptId, "canonical-1");
  // Idempotent replay of the exact receipt still settles.
  assert.equal(client.settleBarrier({ ...exact, receipt }).ok,
    true);
});

// ---- Stage fixture: declared acct-1, probe selects acct-2.
import { createHash } from "node:crypto";
import { main, loadConfigFile } from "../../src/entrypoint.mjs";
import { createOwnedRuntime } from "../../src/owned-runtime/wiring.mjs";
import { resolveAccountHomeFacts }
  from "../../src/owned-runtime/account-home-facts.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { MockRelay, FakeClock, IDS } from "../composition/mock-relay.mjs";
import { MockCodexSeam, makeRegistration } from "../../src/codex-b/mock-seam.mjs";
import { makeSimulatedChild, SIM_POLICY }
  from "./simulated-child.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import { entrypointDepsForHost } from "../fixtures/windows-protector.mjs";

const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const shaHex = (data) =>
  createHash("sha256").update(data).digest("hex");
const tick = () => new Promise((r) => setImmediate(r));

async function stageFixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "slice-c-stage-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  isolateMachineCatalog(t);
  const clock = new FakeClock();
  const relay = new MockRelay({ clock });
  relay.providerSessionRef = "thread-1";
  relay.providerThreadRef = "thread-1";
  const stateRoot = join(dir, "state");
  const helperPath = join(dir, "helper.bin");
  fs.writeFileSync(helperPath, "simulated-helper");
  const env = {
    KANSO_RELAY_AGENT_TOKEN: relay.agentToken,
    KANSO_RELAY_NODE_TOKEN: relay.nodeToken,
    KANSO_REGISTRATION_GRANT: "simulated-grant-token",
  };
  const setupSpec = {
    schemaVersion: 1, kind: "local_node_daemon_setup_spec",
    stateRoot, recipientAgentId: IDS.recipientId,
    helper: { path: helperPath, sha256: sha("simulated-helper") },
    credentials: {
      agentTokenRef: { kind: "env", name: "KANSO_RELAY_AGENT_TOKEN" },
      nodeTokenRef: { kind: "env", name: "KANSO_RELAY_NODE_TOKEN" },
    },
  };
  const setupPath = join(dir, "setup.json");
  const groupRoot = join(dir, "group-a");
  const home1 = join(groupRoot, "accounts", "acct-1");
  const home2 = join(groupRoot, "accounts", "acct-2");
  fs.mkdirSync(home1, { recursive: true });
  fs.mkdirSync(home2, { recursive: true });
  const group = { groupId: "group-a", binding: IDS.recipientId,
    stateRoot: groupRoot, enabled: true,
    accounts: [
      { accountId: "acct-1", label: "one", home: home1,
        enabled: true },
      { accountId: "acct-2", label: "two", home: home2,
        enabled: true }] };
  const declared = { accountId: "acct-1", codexHome: home1,
    homeIdentity: "vol1:file42",
    accountHomeIdentity: "acct-home-a",
    homeRef: "codex-home-a", homeBareName: ".codex-2",
    rolloutPath: null };
  const facts2 = resolveAccountHomeFacts({
    group, account: group.accounts[1], declared });
  const raw = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    ownedRuntime: {
      version: 2, stateRoot, nodeId: IDS.nodeId,
      accountId: "acct-1", accountGroups: [group],
      homeIdentity: declared.homeIdentity,
      accountHomeIdentity: declared.accountHomeIdentity,
      homeRef: declared.homeRef, workspaceRef: "side-project",
      homeBareName: declared.homeBareName, codexHome: home1,
      cwd: "/local/workspace/project", executable: "/sim/codex",
      model: "model-a", allowedModels: ["model-a"],
      policy: SIM_POLICY,
      providerVersionPin: "codex-1.2.3+sha256:abc",
      registrationGrant: {
        credentialRef: { kind: "env",
          name: "KANSO_REGISTRATION_GRANT" },
        expiresAtMs: clock.now() + 600_000, grantId: "grant-1",
      },
      childAdapter: { path: helperPath,
        sha256: sha("simulated-helper"), qualified: false },
      approveOutstandingCheckWrite: true,
    },
  };
  const configPath = join(dir, "config.json");
  const hostDeps = entrypointDepsForHost(setupSpec, raw);
  fs.writeFileSync(setupPath, JSON.stringify(setupSpec));
  fs.writeFileSync(configPath, JSON.stringify(raw), { mode: 0o600 });
  assert.equal(await main(["provision", "--setup", setupPath], {
    env, log: () => {}, writeOutput: () => {},
    ...(hostDeps.provisionDeps
      ? { provisionDeps: hostDeps.provisionDeps } : {}),
  }), 0);

  const { childAdapter } = makeSimulatedChild({});
  const seam = new MockCodexSeam({
    registration: makeRegistration({
      recipientId: IDS.recipientId, generation: 3,
      threadId: "thread-1", homeIdentity: facts2.homeIdentity,
      homeBareName: facts2.homeBareName,
      homeRealPath: facts2.codexHome,
      workspaceCwd: "/local/workspace/project", model: "model-a",
      allowedModels: ["model-a"], policy: SIM_POLICY,
    }),
    snapshot: { threadId: "thread-1",
      homeIdentity: facts2.homeIdentity },
  });
  const registrationPosts = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/delivery-registrations") {
      const body = JSON.parse(options.body);
      registrationPosts.push(body);
      return { ok: true, status: 200, json: async () => ({
        registrationId: IDS.registrationId, nodeId: IDS.nodeId,
        recipientAgentId: IDS.recipientId, providerKind: "codex",
        sessionGeneration: 7, registrationGeneration: 3,
        accountHomeIdentityHash: shaHex(body.accountHomeIdentity),
        providerThreadRefHash: shaHex("thread-1"),
        status: "active", launchId: body.launchId,
        idempotentReplay: false,
      }) };
    }
    return relay.fetch(url, options);
  };
  const percents = { "acct-1": 5, "acct-2": 80 };
  const quotaProbe = async ({ accountId }) => ({
    accountId, providerIdentityHash: `hash-${accountId}`,
    observedAtMs: clock.now(), status: "available",
    remainingPercent: percents[accountId],
    windows: [{ windowMinutes: 300,
      remainingPercent: percents[accountId] },
    { windowMinutes: 10080,
      remainingPercent: percents[accountId] }],
  });
  quotaProbe.qualified = true;
  let releaseTurn = null;
  const connection = makeConnection({
    threadId: "thread-1",
    turnStart: async () => {
      connection.emitServerRequest({
        id: 7, method: "item/commandExecution/requestApproval",
        params: { threadId: "thread-1", turnId: "turn-1",
          command: "simulated" } });
      return { turnId: "turn-1" };
    },
    waitTurn: () => new Promise((resolve) => {
      releaseTurn = () => resolve({ status: "completed" });
    }),
  });
  relay.accountHomeIdentity = facts2.accountHomeIdentity;
  const cfg = validateRelayConfig(raw, env);
  const runtime = createOwnedRuntime({ cfg, env, fetchImpl,
    deps: {
      ...(hostDeps.ownedDeps ?? {}),
      claimable: true, quotaProbe, childAdapter,
      connectionFactory: async () => connection,
      rolloutReader: {
        available: true,
        describe: () => ({
          repository: UPSTREAM_PIN.repository,
          revision: UPSTREAM_PIN.revision,
          features: UPSTREAM_PIN.features, nativeLinked: true,
        }),
        rolloutState: (args) => seam.rolloutState(args),
        observeReceipt: (args) => seam.observeReceipt(args),
        verifyProcess: (args) => seam.verifyProcess(args),
        readThread: (args) => seam.readThread(args),
      },
      now: clock.now,
      setTimer: (fn, ms) => ({ fn, ms, unref() {} }),
      clearTimer: () => {},
      loadConfig: () => loadConfigFile(configPath, env,
        hostDeps.ownedDeps ?? {}),
      configPath,
    } });
  return { dir, clock, relay, stateRoot, configPath, env, raw,
    group, home1, home2, declared, facts2, runtime, connection,
    registrationPosts, releaseTurn: () => releaseTurn?.() };
}

test("P1-6: selected acct-2 facts through finalization", async (t) => {
  const fx = await stageFixture(t);
  const staged = await fx.runtime.stage(
    { approveOutstandingCheckWrite: true });
  assert.equal(staged.status.state, "active",
    JSON.stringify(staged.status));
  const selected = staged.status.selected;
  assert.equal(selected.accountId, "acct-2");
  assert.equal(selected.codexHome, fx.facts2.codexHome);
  assert.equal(selected.homeIdentity, fx.facts2.homeIdentity);
  assert.equal(selected.accountHomeIdentity,
    fx.facts2.accountHomeIdentity);
  assert.equal(selected.homeRef, fx.facts2.homeRef);
  assert.equal(selected.homeBareName, fx.facts2.homeBareName);
  assert.notEqual(selected.homeIdentity, fx.declared.homeIdentity);
  // Registration carried acct-2 identity, never acct-1's.
  assert.equal(fx.registrationPosts.length, 1);
  assert.equal(fx.registrationPosts[0].accountHomeIdentity,
    fx.facts2.accountHomeIdentity);
  // Ack proof names selected facts.
  const ack = fx.runtime.supervisor.record.accepted.proof;
  assert.equal(ack.requested.accountId, "acct-2");
  assert.equal(ack.requested.homeIdentity, fx.facts2.homeIdentity);
  assert.equal(ack.requested.accountHomeIdentity,
    fx.facts2.accountHomeIdentity);
  assert.equal(ack.requested.homeRef, fx.facts2.homeRef);
  assert.equal(ack.requested.codexHome, fx.facts2.codexHome);
  // Final config + registration cache on disk: selected only.
  const revisions = join(fx.stateRoot, "config", "revisions");
  const revision = fs.readdirSync(revisions).sort().at(-1);
  const finalCfg = JSON.parse(fs.readFileSync(
    join(revisions, revision, "config.json"), "utf8"));
  assert.equal(finalCfg.ownedRuntime.accountId, "acct-2");
  assert.equal(finalCfg.ownedRuntime.codexHome, fx.facts2.codexHome);
  assert.equal(finalCfg.ownedRuntime.homeIdentity,
    fx.facts2.homeIdentity);
  assert.equal(finalCfg.ownedRuntime.accountHomeIdentity,
    fx.facts2.accountHomeIdentity);
  assert.equal(finalCfg.ownedRuntime.homeRef, fx.facts2.homeRef);
  assert.equal(
    finalCfg.composition.expectedBinding.homeIdentity,
    fx.facts2.homeIdentity);
  assert.equal(finalCfg.composition.localConfig.homeRealPath,
    fx.facts2.codexHome);
  const cache = JSON.parse(fs.readFileSync(
    join(revisions, revision, "registration.json"), "utf8"));
  assert.equal(cache.homeRef, fx.facts2.homeRef);
  assert.equal(cache.homeIdentityLocal, fx.facts2.homeIdentity);
  assert.equal(cache.accountHomeIdentity,
    fx.facts2.accountHomeIdentity);
  // Exact values, never substring: selected identity may
  // contain declared one as prefix (old+suffix must pass).
  const exactValues = (v, out = []) => {
    if (typeof v === "string") out.push(v);
    else if (v && typeof v === "object")
      Object.values(v).forEach((x) => exactValues(x, out));
    return out;
  };
  const oldId = fx.declared.accountHomeIdentity;
  assert.equal(exactValues({ id: `${oldId}-suffix` })
    .includes(oldId), false);
  const artifactValues = exactValues({ finalCfg, cache });
  assert.equal(artifactValues.includes(oldId), false);
  assert.equal(artifactValues.includes(fx.declared.homeRef),
    false);
  assert.ok(artifactValues.includes(
    fx.facts2.accountHomeIdentity));
  assert.ok(artifactValues.includes(fx.facts2.homeRef));
  await fx.runtime.close("done");
});

test("P1-5: CLI disable fences running runtime, held approval declined", async (t) => {
  const fx = await stageFixture(t);
  await fx.runtime.stage({ approveOutstandingCheckWrite: true });
  const supervisor = fx.runtime.supervisor;
  const revisionBefore =
    fx.runtime.status().accountConfig.consumedRevision;
  assert.equal(fx.runtime.status().accountConfig.postSpawnResidual,
    "next_gate_or_heartbeat; forwarded_frame_not_recalled");
  // Turn in flight with a held approval.
  const delivering = supervisor.deliver({
    text: "simulated", validUntilMs: fx.clock.now() + 60_000,
    attemptId: "attempt-disable" });
  await tick(); await tick();
  const pending = supervisor.broker.pendingSnapshot();
  assert.equal(pending.length, 1, JSON.stringify(pending));
  // Operator disables the selected account through the CLI.
  const out = [];
  const code = await main(["account", "disable", "--config",
    fx.configPath, "--account", "acct-2"], {
    env: fx.env, log: (f) => out.push(JSON.stringify(f)),
    writeOutput: () => {},
    writeText: (v) => out.push(v) });
  assert.equal(code, 0, out.join(""));
  // Claim gate + authority consume the new revision.
  assert.equal(supervisor.claimBlocker(), "account_disabled");
  const status = fx.runtime.status();
  assert.notEqual(status.accountConfig.consumedRevision,
    revisionBefore);
  assert.equal(status.accountConfig.lastBlocker, "account_disabled");
  // Held approval: accept decision writes decline, never accept.
  const decided = supervisor.broker.decide({
    reference: pending[0].reference, decision: "accept",
    authenticated: true });
  assert.equal(decided.ok, false);
  assert.equal(decided.code, "account_disabled");
  const responses = fx.connection.calls
    .filter((c) => Array.isArray(c) && c[0] === "respond");
  assert.ok(responses.length >= 1);
  assert.equal(responses.some(
    (c) => c[2]?.decision === "accept"), false);
  assert.ok(responses.some((c) => c[2]?.decision === "decline"));
  // Fence/retire runs (deferred past the gate).
  await tick(); await tick(); await tick();
  assert.notEqual(supervisor.record.state, "active");
  fx.releaseTurn();
  await delivering.catch(() => null);
  const closed = await fx.runtime.close("done");
  assert.equal(typeof closed.ok, "boolean");
});

test("P1-6: rotation without/borrowed home facts refuses pre-spawn", async () => {
  for (const homeFacts of [null, {
    accountId: "acct-2", groupId: "grp-1",
    codexHome: "/sim/codex-home-2",
    canonicalHome: "/sim/codex-home-2",
    canonicalHomeKey: "/sim/codex-home-2",
    nativeHomeIdentity: "1:2002",
    homeIdentity: "home-hash-1",
    accountHomeIdentity: "acct-home-1", homeRef: "home-a",
    homeBareName: ".codex-1", providerIdentityHash: null,
    rolloutPath: null,
  }]) {
    const clock = makeClock(NOW);
    const h = makeSupervisor({ clock,
      leaseClient: makeLeaseClient(clock,
        { accountId: "acct-2", homeFacts }) });
    await assert.rejects(h.supervisor.launch(harnessRequested()),
      /account_home_identity_unresolved/);
    assert.equal(h.child.calls.includes("resume"), false);
    assert.equal(h.connection.calls.length, 0);
  }
});
