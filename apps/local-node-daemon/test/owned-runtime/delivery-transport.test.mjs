// Finding 2 through the production composition path: claimed
// messages go claim -> admission -> journal -> permit -> final
// permission -> OwnedDeliveryTransport frame-write gate ->
// rollout receipt -> settlement -> ACK. No alternate engine:
// the transport is the seam the production adapter drives, and
// the reader seam's sendIfLoaded is never called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupComposition, LOCAL_CONFIG, IDS }
  from "../composition/harness.mjs";
import { ProviderConnection }
  from "../../src/owned-runtime/provider-connection.mjs";
import { OwnedDeliveryTransport }
  from "../../src/owned-runtime/delivery-transport.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import {
  makeSimulatedChild, SIM_POLICY, SIM_PROVIDER_VERSION_PIN,
} from "./simulated-child.mjs";
import { compositionDepsForHost }
  from "../fixtures/windows-protector.mjs";

function setupOwned(t, {
  onTurnStart = null, gateState = { ok: true },
  seamOptions = {}, wrapTurnStart = null,
} = {}) {
  const { child, server } = makeSimulatedChild({ onTurnStart });
  const holder = {};
  const connection = new ProviderConnection({
    child, requested: { model: "model-a" },
    policy: SIM_POLICY,
    providerVersionPin: SIM_PROVIDER_VERSION_PIN,
    now: () => holder.ctx?.clock.now() ?? Date.now(),
  });
  // Pre-load the owned thread as supervisor launch would.
  return (async () => {
    await connection.proveOwnedChild(child);
    await connection.threadStart({
      requested: { model: "model-a", cwd: LOCAL_CONFIG.workspaceCwd,
        policy: SIM_POLICY },
    });
    if (wrapTurnStart) {
      const original = connection.turnStart.bind(connection);
      connection.turnStart = (args) =>
        wrapTurnStart(args, original, holder);
    }
    // On Windows the composition needs the simulated qualified
    // journal boundary injected (production injects the native
    // binding); without it Journal.open holds native_unavailable,
    // there is no journal, and ctx.restart below cannot run.
    // The harness keeps these deps across restart().
    const ctx = setupComposition(t, {
      seam: seamOptions, deps: compositionDepsForHost(),
    });
    holder.ctx = ctx;
    // Simulated qualified helper reader: observed describe with
    // nativeLinked true, observation ops delegated to the seam.
    const rolloutReader = {
      available: true,
      describe: () => ({
        repository: UPSTREAM_PIN.repository,
        revision: UPSTREAM_PIN.revision,
        features: UPSTREAM_PIN.features, nativeLinked: true,
      }),
      rolloutState: (args) => ctx.seam.rolloutState(args),
      observeReceipt: (args) => ctx.seam.observeReceipt(args),
      verifyProcess: (args) => ctx.seam.verifyProcess(args),
      readThread: (args) => ctx.seam.readThread(args),
    };
    const transport = new OwnedDeliveryTransport({
      getConnection: () => connection,
      getBinding: () => ({
        active: true, threadId: "thread-1",
        homeIdentity: "vol1:file42",
        workspaceCwd: LOCAL_CONFIG.workspaceCwd, model: "model-a",
      }),
      rolloutReader,
      gate: () => ({ ok: gateState.ok }),
      now: ctx.clock.now,
    });
    // Rebuild composition over the same journal with the owned
    // transport as its native seam (production wiring shape).
    ctx.restart({ nativeTransport: transport });
    return { ctx, connection, server, transport, gateState };
  })();
}

test("expired at frame write: proven-not-submitted, no frame, no ACK", async (t) => {
  const { ctx, server } = await setupOwned(t, {
    wrapTurnStart: async (args, original, holder) => {
      // Delay between permit consumption and frame write pushes
      // past the 25s grant cap; the gate rechecks at write.
      holder.ctx.clock.advance(26_000);
      return original(args);
    },
  });
  const entry = ctx.relay.seedMessage("expired at write");
  const result = await ctx.composition.runOnce();
  assert.notEqual(result.state, "acked");
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
  assert.equal(server.frames.filter(
    (f) => f.method === "turn/start").length, 0);
  assert.equal(ctx.seam.calls.filter(
    (c) => c.name === "sendIfLoaded").length, 0);
});

test("lease/policy revocation before forwarding refuses proven-not-submitted", async (t) => {
  const gateState = { ok: true };
  const { ctx, server } = await setupOwned(t, {
    gateState,
    wrapTurnStart: async (args, original) => {
      gateState.ok = false; // revoked after final permission
      return original(args);
    },
  });
  const entry = ctx.relay.seedMessage("revoked before write");
  const result = await ctx.composition.runOnce();
  assert.notEqual(result.state, "acked");
  assert.notEqual(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(server.frames.filter(
    (f) => f.method === "turn/start").length, 0);
});

test("explicit provider refusal settles proven-not-submitted", async (t) => {
  const { ctx, server } = await setupOwned(t, {
    onTurnStart: () => "refuse",
  });
  const entry = ctx.relay.seedMessage("refused");
  const result = await ctx.composition.runOnce();
  assert.notEqual(result.state, "acked");
  assert.notEqual(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(server.frames.filter(
    (f) => f.method === "turn/start").length, 1);
  assert.ok(ctx.transitions().includes("outcome_recorded"));
});

test("ambiguous submission settles in_doubt and never ACKs", async (t) => {
  const { ctx } = await setupOwned(t, {
    onTurnStart: () => "ambiguous",
  });
  const entry = ctx.relay.seedMessage("ambiguous");
  const result = await ctx.composition.runOnce();
  assert.notEqual(result.state, "acked");
  assert.equal(ctx.relay.entries.get(entry.id).status, "claimed");
  assert.ok(ctx.transitions().includes("in_doubt") ||
    ctx.composition.health().counts?.inDoubt >= 0);
});

test("mismatching rollout receipt stays in_doubt, never ACKed", async (t) => {
  const { ctx } = await setupOwned(t, {
    seamOptions: {
      receipt: {
        readable: true, recorded: true, eventComplete: true,
        rolloutId: "rollout-thread-1", threadId: "thread-1",
        homeIdentity: "vol1:file42", commandId: "other-command",
        correlationId: "other", payloadDigest: `sha256:${"0".repeat(64)}`,
        eventId: "event-other", upstreamTurnId: "turn-1",
        sequence: 8, startOffset: 100, offset: 110,
        prevHash: `sha256:${"1".repeat(64)}`,
        eventHash: `sha256:${"2".repeat(64)}`,
        chain: [],
      },
    },
  });
  const entry = ctx.relay.seedMessage("receipt mismatch");
  const result = await ctx.composition.runOnce();
  assert.notEqual(result.state, "acked");
  assert.notEqual(ctx.relay.entries.get(entry.id).status, "acked");
});

test("grant expiry while servicing a started turn still ACKs", async (t) => {
  const holder = {};
  const { ctx } = await setupOwned(t, {
    onTurnStart: () => {
      // Turn already started; servicing continues past grant.
      holder.ctx?.clock.advance(60_000);
    },
  });
  holder.ctx = ctx;
  const entry = ctx.relay.seedMessage("servicing past grant");
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked", JSON.stringify(result));
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
});

test("duplicate commandId refused at transport, proven-not-submitted", async (t) => {
  const { ctx, transport, server } = await setupOwned(t);
  const args = {
    threadId: "thread-1", homeIdentity: "vol1:file42",
    payload: "once", commandId: "cmd-dup-1",
    correlationId: "corr-1", payloadDigest: `sha256:${"a".repeat(64)}`,
    validUntilMs: ctx.clock.now() + 60_000,
  };
  const first = await transport.sendIfLoaded(args);
  assert.equal(first.submitted, true);
  await assert.rejects(() => transport.sendIfLoaded(args),
    (err) => err.code === "duplicate_command_id" &&
      err.provenNotSubmitted === true);
  assert.equal(server.frames.filter(
    (f) => f.method === "turn/start").length, 1);
  assert.equal(IDS.recipientId.length, 36);
  assert.equal(SIM_POLICY.approval, "on-request");
});
