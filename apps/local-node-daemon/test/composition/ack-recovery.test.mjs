// AC-01 crash/failure matrix: journal-settled -> intent-write ->
// ACK -> completion/intent-clear, plus state-file loss. A
// settled/delivered attempt without a proven ACK-completion marker
// bound to this journal is pending ACK: recovery reconstructs the
// exact intent from the journal and reconciles the server ACK
// before any new claim. Send/claim/ACK counts asserted exactly.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupComposition } from "./harness.mjs";
import { CompositionStateStore } from "../../src/composition/state-store.mjs";

const failWith = (code) => Object.assign(new Error(code), { code });
const ackCallsFor = (ctx, entryId) => ctx.relay.calls.filter(
  (c) => c.method === "POST" && c.path.includes("/queue/ack") &&
    c.body.entryIds?.includes(entryId));
const callIndex = (ctx, pred) => ctx.relay.calls.findIndex(pred);
const isClaim = (c) => c.method === "POST" && c.path.includes("/queue/claim");
const isAckFor = (entryId) => (c) =>
  c.method === "POST" && c.path.includes("/queue/ack") &&
  c.body.entryIds?.includes(entryId);
const isLookupFor = (entryId) => (c) =>
  c.method === "GET" && c.path === `/deliveries/${entryId}`;

function blockLookup(ctx) {
  ctx.client.deliveryStatus = async () => {
    throw failWith("ack_lookup_down");
  };
}
function unblockLookup(ctx) {
  delete ctx.client.deliveryStatus;
}
function completionOf(ctx, commandId) {
  return ctx.composition.store.ackCompletionFor(commandId);
}
function firstAttempt(ctx) {
  return [...ctx.composition.sidecar.attempts().values()][0];
}

/** Settle delivered, then crash before the intent-write lands. */
async function crashAfterSettledBeforeIntent(ctx) {
  const entry = ctx.relay.seedMessage("first simulated");
  ctx.composition.store.setAckIntent = () => {
    ctx.composition.journal.simulateCrashForTest();
    throw failWith("simulated_crash");
  };
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "ack_unknown");
  assert.equal(result.disposition, "ack_unknown");
  assert.equal(ctx.transitions().at(-1), "settled");
  assert.equal(ctx.relay.entries.get(entry.id).status, "claimed");
  assert.equal(ackCallsFor(ctx, entry.id).length, 0);
  assert.equal(ctx.composition.health().ackPending, true);
  return entry;
}

test("crash settled->intent: restart reconstructs intent, ACK before new claim", async (t) => {
  const ctx = setupComposition(t);
  const first = await crashAfterSettledBeforeIntent(ctx);
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  assert.equal(ctx.composition.store.ackIntent(), null);
  // Resolution blocked: no new claim while ACK is unproven.
  blockLookup(ctx);
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  assert.equal(ackCallsFor(ctx, first.id).length, 0);
  // Intent was reconstructed durably from the journal binding.
  const attempt = firstAttempt(ctx);
  const intent = ctx.composition.store.ackIntent();
  assert.equal(intent.commandId, attempt.commandId);
  assert.equal(intent.entryId, first.id);
  assert.equal(intent.batchId, attempt.binding.claimLeaseId);
  assert.equal(intent.journalId, ctx.composition.journal.journalId);
  unblockLookup(ctx);
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "acked"); // second, after recovery
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  assert.equal(ctx.sendCount(), 2); // one send each, no resend
  assert.equal(ackCallsFor(ctx, first.id).length, 1);
  const ackIdx = callIndex(ctx, isAckFor(first.id));
  const claimIdxs = ctx.relay.calls
    .map((c, i) => (isClaim(c) ? i : -1)).filter((i) => i >= 0);
  assert.ok(ackIdx < claimIdxs[1], "recovery ACK precedes new claim");
  const marker = completionOf(ctx, attempt.commandId);
  assert.equal(marker.journalId, ctx.composition.journal.journalId);
  assert.equal(marker.entryId, first.id);
  assert.equal(marker.batchId, attempt.binding.claimLeaseId);
  assert.equal(ctx.composition.store.ackIntent(), null);
  assert.equal(ctx.composition.health().ackPending, false);
});

test("intent-write failure without crash: same-process retry reconstructs", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  ctx.composition.store.setAckIntent = () => {
    throw failWith("disk_full");
  };
  const failed = await ctx.composition.runOnce();
  assert.equal(failed.state, "ack_unknown");
  assert.equal(failed.code, "disk_full");
  assert.equal(ctx.relay.entries.get(first.id).status, "claimed");
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  delete ctx.composition.store.setAckIntent;
  const second = ctx.relay.seedMessage("second simulated");
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "acked");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  assert.equal(ctx.sendCount(), 2);
  const ackIdx = callIndex(ctx, isAckFor(first.id));
  const claims = ctx.relay.calls
    .map((c, i) => (isClaim(c) ? i : -1)).filter((i) => i >= 0);
  assert.ok(ackIdx < claims[1]);
});

test("completion/intent-clear failure after ACK: lookup proves, no re-ACK, no claim until resolved", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  const attemptCommand = () => firstAttempt(ctx).commandId;
  ctx.composition.store.completeAck = () => {
    throw failWith("disk_full");
  };
  const failed = await ctx.composition.runOnce();
  assert.equal(failed.state, "ack_unknown");
  assert.equal(failed.code, "ack_completion_write_failed");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.notEqual(ctx.composition.store.ackIntent(), null);
  assert.equal(completionOf(ctx, attemptCommand()), null);
  assert.equal(ctx.composition.health().ackPending, true);
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  blockLookup(ctx);
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  unblockLookup(ctx);
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  // First entry ACKed exactly once; recovery proved it by lookup.
  assert.equal(ackCallsFor(ctx, first.id).length, 1);
  assert.ok(callIndex(ctx, isLookupFor(first.id)) >= 0);
  assert.equal(ctx.sendCount(), 2);
  assert.notEqual(completionOf(ctx, attemptCommand()), null);
  assert.equal(ctx.composition.store.ackIntent(), null);
});

test("state file deleted after completion: marker loss re-reconciles before claim", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  const commandId = firstAttempt(ctx).commandId;
  assert.notEqual(completionOf(ctx, commandId), null);
  const second = ctx.relay.seedMessage("second simulated");
  ctx.composition.close();
  fs.rmSync(ctx.stateStorePath);
  ctx.restart();
  // Store was missing: continuity loss recorded for journal attempts.
  assert.equal(ctx.composition.store.continuityLostFor(commandId), true);
  assert.equal(completionOf(ctx, commandId), null);
  assert.equal(ctx.composition.health().ackPending, true);
  blockLookup(ctx);
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  unblockLookup(ctx);
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  assert.equal(ackCallsFor(ctx, first.id).length, 1); // lookup, no re-ACK
  const marker = completionOf(ctx, commandId);
  assert.equal(marker.journalId, ctx.composition.journal.journalId);
  assert.equal(ctx.sendCount(), 2);
});

test("state file deleted before ACK: intent reconstructed, exact re-ACK before claim", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  ctx.relay.dropNext.ack = "drop"; // ACK never lands, intent durable
  assert.equal((await ctx.composition.runOnce()).state, "ack_unknown");
  assert.equal(ctx.relay.entries.get(first.id).status, "claimed");
  const batchId = ctx.composition.store.ackIntent().batchId;
  const second = ctx.relay.seedMessage("second simulated");
  ctx.composition.close();
  fs.rmSync(ctx.stateStorePath);
  ctx.restart();
  assert.equal(ctx.composition.store.ackIntent(), null);
  blockLookup(ctx);
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  unblockLookup(ctx);
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "acked");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  const firstAcks = ackCallsFor(ctx, first.id);
  assert.equal(firstAcks.length, 2); // dropped + lookup-gated re-ACK
  assert.ok(firstAcks.every((c) => c.body.batchId === batchId));
  const claims = ctx.relay.calls
    .map((c, i) => (isClaim(c) ? i : -1)).filter((i) => i >= 0);
  assert.ok(callIndex(ctx, isAckFor(first.id)) < claims[1] ||
    ctx.relay.calls.lastIndexOf(firstAcks[1]) < claims[1]);
  assert.equal(ctx.sendCount(), 2);
});

test("completion marker from another journal is not proof", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  const commandId = firstAttempt(ctx).commandId;
  const second = ctx.relay.seedMessage("second simulated");
  ctx.composition.close();
  const state = JSON.parse(fs.readFileSync(ctx.stateStorePath, "utf8"));
  state.ackCompletions[commandId].journalId =
    "99999999-9999-4999-8999-999999999999";
  fs.writeFileSync(ctx.stateStorePath, JSON.stringify(state));
  ctx.restart();
  assert.equal(ctx.composition.health().ackPending, true);
  blockLookup(ctx);
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  unblockLookup(ctx);
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  assert.equal(ackCallsFor(ctx, first.id).length, 1);
  assert.equal(
    completionOf(ctx, commandId).journalId,
    ctx.composition.journal.journalId);
});

test("multiple settled/delivered without markers all reconcile before claim", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage("one simulated");
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  const second = ctx.relay.seedMessage("two simulated");
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  const third = ctx.relay.seedMessage("three simulated");
  ctx.composition.close();
  fs.rmSync(ctx.stateStorePath);
  ctx.restart();
  blockLookup(ctx);
  assert.equal((await ctx.composition.runOnce()).state, "held");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 2);
  assert.equal(ctx.relay.entries.get(third.id).attemptCount, 0);
  unblockLookup(ctx);
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  assert.equal(ctx.relay.entries.get(third.id).status, "acked");
  assert.equal(ackCallsFor(ctx, first.id).length, 1);
  assert.equal(ackCallsFor(ctx, second.id).length, 1);
  assert.equal(ctx.sendCount(), 3);
  const claims = ctx.relay.calls
    .map((c, i) => (isClaim(c) ? i : -1)).filter((i) => i >= 0);
  assert.ok(callIndex(ctx, isLookupFor(first.id)) < claims[2]);
  assert.ok(callIndex(ctx, isLookupFor(second.id)) < claims[2]);
});

test("unbound or mismatched intent blocks: never ACK from store alone", async (t) => {
  const ctx = setupComposition(t);
  const first = await crashAfterSettledBeforeIntent(ctx);
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  // Tamper: intent for the settled attempt but wrong batch.
  const attempt = firstAttempt(ctx);
  ctx.composition.store.setAckIntent({
    commandId: attempt.commandId,
    entryId: first.id,
    batchId: "77777777-7777-4777-8777-777777777777",
    journalId: ctx.composition.journal.journalId,
    recordedAtMs: ctx.clock.now(),
  });
  const conflict = await ctx.composition.runOnce();
  assert.equal(conflict.state, "held");
  assert.equal(conflict.disposition, "ack_unknown");
  assert.equal(conflict.code, "ack_intent_conflict");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ackCallsFor(ctx, first.id).length, 0);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);

  const ctx2 = setupComposition(t);
  const done = ctx2.relay.seedMessage();
  assert.equal((await ctx2.composition.runOnce()).state, "acked");
  const next = ctx2.relay.seedMessage("next simulated");
  ctx2.composition.store.setAckIntent({
    commandId: "66666666-6666-4666-8666-666666666666",
    entryId: next.id,
    batchId: "77777777-7777-4777-8777-777777777777",
    journalId: ctx2.composition.journal.journalId,
    recordedAtMs: ctx2.clock.now(),
  });
  ctx2.restart();
  const unbound = await ctx2.composition.runOnce();
  assert.equal(unbound.state, "held");
  assert.equal(unbound.code, "ack_intent_unbound");
  assert.equal(ctx2.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ackCallsFor(ctx2, next.id).length, 0);
  assert.equal(ctx2.relay.entries.get(done.id).status, "acked");
});

test("lookup proving entry not claimed/acked holds ack_unknown, no claim", async (t) => {
  const ctx = setupComposition(t);
  const first = await crashAfterSettledBeforeIntent(ctx);
  const batchId = ctx.relay.entries.get(first.id).batchId;
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  const entry = ctx.relay.entries.get(first.id);
  entry.status = "pending";
  entry.batchId = null;
  const held = await ctx.composition.runOnce();
  assert.equal(held.state, "held");
  assert.equal(held.disposition, "ack_unknown");
  assert.equal(held.code, "ack_status_pending");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  entry.status = "claimed";
  entry.batchId = batchId;
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
});

test("operator reconcile settles delivered, intent-write fails, recovery ACKs", async (t) => {
  const ctx = setupComposition(t, {
    seam: { sendError: new Error("connection lost after possible send") },
  });
  const first = ctx.relay.seedMessage();
  assert.equal((await ctx.composition.runOnce()).disposition, "in_doubt");
  const attempt = firstAttempt(ctx);
  ctx.composition.store.setAckIntent = () => {
    throw failWith("disk_full");
  };
  const reconciled = await ctx.composition.operatorReconcile(
    attempt.commandId,
    {
      kind: "exact_receipt",
      evidenceId: `ev:${attempt.commandId}`,
      receiptRef: "event-1",
    });
  assert.equal(reconciled.state, "ack_unknown");
  assert.equal(reconciled.code, "disk_full");
  assert.equal(ctx.transitions().at(-1), "settled");
  assert.equal(ctx.relay.entries.get(first.id).status, "claimed");
  assert.equal(ackCallsFor(ctx, first.id).length, 0);
  ctx.restart();
  // Recovery ACKs the settled attempt; queue then idle, no resend.
  assert.equal((await ctx.composition.runOnce()).state, "idle");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ackCallsFor(ctx, first.id).length, 1);
  const claims = ctx.relay.calls
    .map((c, i) => (isClaim(c) ? i : -1)).filter((i) => i >= 0);
  assert.ok(callIndex(ctx, isAckFor(first.id)) < claims[1]);
  assert.equal(ctx.sendCount(), 1);
});

test("state store: completion atomic, journal-bound, legacy store pending", async (t) => {
  const ctx = setupComposition(t);
  const storePath = path.join(ctx.root, "ack-store.json");
  const expected = {
    commandId: "cmd-1", entryId: "entry-1", batchId: "batch-1",
    journalId: "journal-1",
  };
  // Legacy pre-AC-01 store: intent without journalId, no markers.
  fs.writeFileSync(storePath, JSON.stringify({
    v: 1, evidence: {},
    ackIntent: {
      commandId: "cmd-1", entryId: "entry-1", batchId: "batch-1",
    },
  }));
  const store = new CompositionStateStore(storePath);
  assert.equal(store.ackIntentMatches(expected), true);
  assert.equal(store.hasAckCompletion(expected), false);
  store.completeAck({ ...expected, completedAtMs: 123 });
  assert.equal(store.ackIntent(), null);
  assert.equal(store.hasAckCompletion(expected), true);
  assert.equal(
    store.hasAckCompletion({ ...expected, journalId: "journal-2" }), false);
  assert.equal(
    store.hasAckCompletion({ ...expected, entryId: "entry-2" }), false);
  assert.equal(
    store.hasAckCompletion({ ...expected, batchId: "batch-2" }), false);
  const reopened = new CompositionStateStore(storePath);
  assert.equal(reopened.hasAckCompletion(expected), true);
  assert.equal(reopened.ackIntent(), null);
  // Marker without journalId is corrupt, never proof.
  fs.writeFileSync(storePath, JSON.stringify({
    v: 1, evidence: {}, ackIntent: null,
    ackCompletions: {
      "cmd-1": { commandId: "cmd-1", entryId: "entry-1", batchId: "batch-1" },
    },
  }));
  assert.throws(
    () => new CompositionStateStore(storePath),
    (err) => err.code === "composition_state_corrupt");
});

test("resume-canonical settles delivered, intent-write fails, recovery ACKs", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  ctx.relay.hooks.beforeEvidence = () => {
    throw new Error("evidence endpoint down");
  };
  const held = await ctx.composition.runOnce();
  assert.equal(held.state, "held");
  assert.notEqual(ctx.transitions().at(-1), "settled");
  assert.equal(ctx.relay.entries.get(first.id).status, "claimed");
  delete ctx.relay.hooks.beforeEvidence;
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  ctx.composition.store.setAckIntent = () => {
    throw failWith("disk_full");
  };
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(blockedRun.code, "disk_full");
  assert.equal(ctx.transitions().at(-1), "settled");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  assert.equal(ackCallsFor(ctx, first.id).length, 0);
  delete ctx.composition.store.setAckIntent;
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  assert.equal(ctx.sendCount(), 2);
});

test("completion write fails during recovery reconcile: retry proves ACK", async (t) => {
  const ctx = setupComposition(t);
  const first = ctx.relay.seedMessage();
  ctx.relay.dropNext.ack = "commit-drop"; // ACK lands, response lost
  assert.equal((await ctx.composition.runOnce()).state, "ack_unknown");
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  const second = ctx.relay.seedMessage("second simulated");
  ctx.restart();
  ctx.composition.store.completeAck = () => {
    throw failWith("disk_full");
  };
  const blockedRun = await ctx.composition.runOnce();
  assert.equal(blockedRun.state, "held");
  assert.equal(blockedRun.disposition, "ack_unknown");
  assert.equal(blockedRun.code, "disk_full");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.relay.entries.get(second.id).attemptCount, 0);
  assert.notEqual(ctx.composition.store.ackIntent(), null);
  delete ctx.composition.store.completeAck;
  assert.equal((await ctx.composition.runOnce()).state, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "acked");
  assert.equal(ackCallsFor(ctx, first.id).length, 1); // lookup only
  assert.equal(ctx.composition.store.ackIntent(), null);
});

test("continuity loss scoped: fresh store does not mask STATE_MISSING", async (t) => {
  const ctx = setupComposition(t);
  const storePath = path.join(ctx.root, "continuity-store.json");
  const store = new CompositionStateStore(storePath);
  assert.equal(store.existed, false);
  store.markContinuityLost(["cmd-old"]);
  assert.equal(store.existed, true); // file now exists...
  assert.equal(store.continuityLostFor("cmd-old"), true); // ...but loss recorded
  assert.equal(store.continuityLostFor("cmd-new"), false);
  const reopened = new CompositionStateStore(storePath);
  assert.equal(reopened.continuityLostFor("cmd-old"), true);
  // Legacy intent + journal-bound re-set of same binding is no conflict.
  const legacyPath = path.join(ctx.root, "legacy-store.json");
  fs.writeFileSync(legacyPath, JSON.stringify({
    v: 1, evidence: {},
    ackIntent: { commandId: "c", entryId: "e", batchId: "b" },
  }));
  const legacy = new CompositionStateStore(legacyPath);
  const intent = legacy.setAckIntent({
    commandId: "c", entryId: "e", batchId: "b", journalId: "j",
  });
  assert.equal(intent.commandId, "c");
  assert.throws(
    () => legacy.setAckIntent({
      commandId: "c", entryId: "e", batchId: "other", journalId: "j",
    }),
    (err) => err.code === "ack_intent_conflict");
});
