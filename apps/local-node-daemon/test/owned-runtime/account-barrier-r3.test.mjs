// PR #136 round 3 regressions (P1-R2-2/P1-R2-3):
// production delivery goes composition -> transport, never
// raw supervisor.deliver(), so a forwarded frame whose ACK
// is lost must still raise the durable binding barrier and
// block close; a submission still in flight before any
// turnId must fence retirement the same way; and a
// conditional handoff approval must name the exact attempt
// set bijectively (no duplicate widening). Simulated only:
// MockRelay + fake connection/child, real composition,
// transport, supervisor, registry and barrier.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, loadConfigFile } from "../../src/entrypoint.mjs";
import { createOwnedRuntime }
  from "../../src/owned-runtime/wiring.mjs";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { validateAccountGroups }
  from "../../src/owned-runtime/account-groups.mjs";
import { approveHandoffIn }
  from "../../src/owned-runtime/account-group-barrier.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { MockRelay, FakeClock, IDS }
  from "../composition/mock-relay.mjs";
import { MockCodexSeam, makeRegistration }
  from "../../src/codex-b/mock-seam.mjs";
import { makeSimulatedChild, SIM_POLICY }
  from "./simulated-child.mjs";
import { makeConnection } from "../runtime/harness.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import { entrypointDepsForHost }
  from "../fixtures/windows-protector.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const shaHex = (data) =>
  createHash("sha256").update(data).digest("hex");

// Stage fixture (shape of slice-c stageFixture): declared
// acct-1 is also the probe-selected account.
async function stageFixture(t, { turnStart = null } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "barrier-r3-"));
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
      threadId: "thread-1",
      homeIdentity: declared.homeIdentity,
      homeBareName: declared.homeBareName,
      homeRealPath: home1,
      workspaceCwd: "/local/workspace/project", model: "model-a",
      allowedModels: ["model-a"], policy: SIM_POLICY,
    }),
    snapshot: { threadId: "thread-1",
      homeIdentity: declared.homeIdentity },
  });
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/delivery-registrations") {
      const body = JSON.parse(options.body);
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
  const percents = { "acct-1": 80, "acct-2": 70 };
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
  const connection = makeConnection({
    threadId: "thread-1",
    turnStart: turnStart ?? (async () => ({ turnId: "turn-1" })),
  });
  relay.accountHomeIdentity = declared.accountHomeIdentity;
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
  const turnStarts = () => connection.calls
    .filter((c) => Array.isArray(c) && c[0] === "turnStart").length;
  return { dir, clock, relay, group, runtime, connection,
    turnStarts };
}

test("P1-R2-2 default path: forwarded frame, ACK lost -> barrier, close blocked, durable", async (t) => {
  const fx = await stageFixture(t);
  const staged = await fx.runtime.stage(
    { approveOutstandingCheckWrite: true });
  assert.equal(staged.status.state, "active",
    JSON.stringify(staged.status));
  assert.equal(staged.status.selected.accountId, "acct-1");
  const launchId = staged.status.launchId;
  const epoch = staged.status.selected.epoch;
  const entry = fx.relay.seedMessage("ack will be lost");
  fx.relay.dropNext.ack = "drop"; // ACK lost before commit
  const result = await fx.runtime.runOnce();
  assert.notEqual(result.state, "acked", JSON.stringify(result));
  assert.ok(["in_doubt", "ack_unknown"]
    .includes(result.disposition), JSON.stringify(result));
  assert.equal(fx.turnStarts(), 1);
  assert.equal(fx.relay.entries.get(entry.id).status, "claimed");
  // Barrier exists immediately, naming the exact attempt
  // (the ack_unknown result itself carries no commandId;
  // the tracker bound it from the transport submission).
  let barrier = fx.runtime.accountRegistry
    .barrierFor(IDS.recipientId);
  assert.ok(barrier, "barrier must exist after ACK loss");
  const commandId = barrier.attempts[0].attemptId;
  assert.equal(typeof commandId, "string");
  assert.equal(
    fx.runtime.supervisor.broker.compositionCommandId,
    commandId);
  assert.equal(barrier.state, "unresolved");
  assert.equal(barrier.attempts.length, 1);
  assert.equal(barrier.attempts[0].attemptId, commandId);
  assert.equal(barrier.attempts[0].launchId, launchId);
  assert.equal(barrier.attempts[0].accountId, "acct-1");
  assert.equal(barrier.attempts[0].epoch, epoch);
  assert.equal(barrier.attempts[0].kind, "delivery");
  assert.equal(fx.runtime.accountRegistry
    .barrierBlocker(IDS.recipientId), "reconciliation_barrier");
  // No replay: a second runOnce holds, sends nothing.
  const again = await fx.runtime.runOnce();
  assert.equal(again.state, "held", JSON.stringify(again));
  assert.equal(fx.turnStarts(), 1);
  // Close is blocked by the unresolved attempt, not clean.
  // (Authority-loss fence may already be retiring in the
  // background; wait for that settlement to land, then a
  // retry close still refuses clean closure.)
  let closed = await fx.runtime.close("done");
  for (let i = 0; i < 50 &&
      fx.runtime.supervisor.record.state === "retiring"; i++) {
    await new Promise((r) => setImmediate(r));
  }
  if (closed.code === "retirement_in_progress") {
    closed = await fx.runtime.close("done");
  }
  assert.equal(closed.ok, false, JSON.stringify(closed));
  assert.notEqual(fx.runtime.supervisor.record.state, "closed");
  const block = fx.runtime.supervisor.record.deliveryBlock;
  assert.equal(block.attemptId, commandId);
  assert.equal(block.launchId, launchId);
  barrier = fx.runtime.accountRegistry.barrierFor(IDS.recipientId);
  assert.equal(barrier.attempts[0].processOwnership, "released");
  assert.equal(barrier.state, "unresolved");
  // Durable across restart: fresh registry over same state.
  const restarted = new AccountGroupRegistry({
    groups: validateAccountGroups([fx.group]),
    now: fx.clock.now,
  }).load();
  const durable = restarted.barrierFor(IDS.recipientId);
  assert.ok(durable, "barrier must survive restart");
  assert.equal(durable.attempts[0].attemptId, commandId);
  assert.equal(restarted.barrierBlocker(IDS.recipientId),
    "reconciliation_barrier");
});

test("P1-R2-2 pre-ACK retirement: submission in flight, no turnId -> barrier before release", async (t) => {
  let entered;
  let openGate;
  const enteredP = new Promise((r) => { entered = r; });
  const gateP = new Promise((r) => { openGate = r; });
  const fx = await stageFixture(t, {
    turnStart: async () => {
      entered(); // frame forwarded, ACK/turnId not yet back
      await gateP;
      const err = new Error("transport_lost");
      err.code = "transport_lost";
      throw err;
    },
  });
  const staged = await fx.runtime.stage(
    { approveOutstandingCheckWrite: true });
  assert.equal(staged.status.state, "active");
  fx.relay.seedMessage("pre-ack retirement");
  const running = fx.runtime.runOnce();
  await enteredP;
  const broker = fx.runtime.supervisor.broker;
  assert.equal(broker.activeTurnId, null);
  const commandId = broker.compositionCommandId;
  assert.equal(typeof commandId, "string");
  // Retire while the submission is still in flight.
  const retired = await fx.runtime.supervisor
    .retire("test_retire_pre_ack");
  assert.equal(retired.ok, false, JSON.stringify(retired));
  assert.notEqual(fx.runtime.supervisor.record.state, "closed");
  const block = fx.runtime.supervisor.record.deliveryBlock;
  assert.equal(block.attemptId, commandId);
  assert.equal(block.turnId, null);
  let barrier = fx.runtime.accountRegistry
    .barrierFor(IDS.recipientId);
  assert.ok(barrier, "barrier must exist before release");
  assert.equal(barrier.attempts[0].attemptId, commandId);
  assert.equal(barrier.attempts[0].accountId, "acct-1");
  assert.equal(barrier.attempts[0].processOwnership, "released");
  // The old submission now resolves ambiguous: no replay,
  // barrier stands, replacement stays blocked.
  openGate();
  const result = await running;
  assert.notEqual(result.state, "acked", JSON.stringify(result));
  assert.equal(fx.turnStarts(), 1);
  barrier = fx.runtime.accountRegistry.barrierFor(IDS.recipientId);
  assert.equal(barrier.state, "unresolved");
  assert.equal(barrier.attempts.length, 1);
  assert.equal(fx.runtime.accountRegistry
    .barrierBlocker(IDS.recipientId), "reconciliation_barrier");
  const closed = await fx.runtime.close("done");
  assert.equal(closed.ok, false, JSON.stringify(closed));
});

const one = { attemptId: "attempt-one", launchId: "launch-1",
  accountId: "acct-1", epoch: 1 };
const two = { attemptId: "attempt-two", launchId: "launch-2",
  accountId: "acct-2", epoch: 2 };

function handoffState() {
  return { barriers: { bind: {
    binding: "bind", state: "unresolved", handoff: null,
    attempts: [one, two].map((a) => ({ ...a, kind: "delivery",
      processOwnership: "released" })),
  } } };
}

function handoffArgs(named, approvalNamed) {
  return {
    attempts: named, toAccountId: "acct-3", toEpoch: 5,
    toLaunchId: null, reason: "quarantine old attempts",
    approvedBy: "hanah",
    approval: { kind: "conditional_handoff",
      approvalId: "approval-1", binding: "bind",
      attempts: approvalNamed, toAccountId: "acct-3",
      toLaunchId: null, toEpoch: 5, approvedBy: "hanah" },
  };
}

test("P1-R2-3 handoff attempt set is an exact bijection", () => {
  const verify = () => true;
  // Permuted exact set passes.
  let state = handoffState();
  let verdict = approveHandoffIn(state, "bind",
    handoffArgs([two, one], [one, two]), 1000, verify);
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(state.barriers.bind.state, "handoff_approved");
  assert.deepEqual(
    state.barriers.bind.handoff.attempts
      .map((a) => a.attemptId).sort(),
    ["attempt-one", "attempt-two"]);
  // Duplicate, missing, extra and inexact tuples reject on
  // either the request or the verified approval side, and
  // never widen the approval to an unnamed attempt.
  const extra = { attemptId: "attempt-three",
    launchId: "launch-3", accountId: "acct-3", epoch: 3 };
  const cases = [
    [[one, two], [one, one]], // approval duplicates one
    [[one, one], [one, two]], // request duplicates one
    [[one, one], [one, one]], // both duplicate one
    [[one], [one]], // missing two
    [[one, two], [two]], // approval missing one
    [[one, two, extra], [one, two, extra]], // extra
    [[one, { ...two, epoch: 99 }],
      [one, { ...two, epoch: 99 }]], // inexact tuple
    [[one, two], [one, { ...two, accountId: "acct-9" }]],
  ];
  for (const [named, approvalNamed] of cases) {
    state = handoffState();
    verdict = approveHandoffIn(state, "bind",
      handoffArgs(named, approvalNamed), 1000, verify);
    assert.equal(verdict.ok, false,
      JSON.stringify({ named, approvalNamed, verdict }));
    assert.equal(verdict.code, "handoff_invalid");
    assert.equal(state.barriers.bind.state, "unresolved");
    assert.equal(state.barriers.bind.handoff, null);
  }
});
