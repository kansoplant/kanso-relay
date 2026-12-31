// Step E gate-closure wiring tests (PR2): fence verify, pre-claim
// outstanding/provenance/evidence gate, defer/confirm branches,
// ack-status lookup, G7 receipt-anchor recovery. Pure logic is
// covered in disposition-v2.test.mjs; these prove the wiring.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupComposition, IDS } from "./harness.mjs";
import {
  RelayClient, endpointAllowedForMode,
} from "../../src/relay/client.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { ClaimGatekeeper } from "../../src/relay/gatekeeper.mjs";
import { verifyMailboxFence } from "../../src/composition/preclaim-gate.mjs";
import { reconcileAckIntent } from "../../src/composition/wiring.mjs";
import { S1CanonicalConfirmer } from "../../src/composition/s1-adapters.mjs";

const SENDER = "55555555-5555-4555-8555-555555555555";
const RUN = "66666666-6666-4666-8666-666666666666";

test("allowlist: shadow never calls gate endpoints; single_route exact", () => {
  for (const [method, path] of [
    ["GET", "/queue/mailbox-fence"],
    ["POST", "/node/outstanding-check"],
    ["POST", "/deliveries/d/attempts/a/defer"],
    ["POST", "/deliveries/d/attempts/a/disposition-confirm"],
  ]) {
    assert.equal(endpointAllowedForMode("shadow", method, path), false, path);
    assert.equal(endpointAllowedForMode("single_route", method, path), true, path);
    assert.equal(endpointAllowedForMode("disabled", method, path), false, path);
  }
  // Daemon verifies the fence only: acquire/release stay operator.
  assert.equal(endpointAllowedForMode(
    "single_route", "POST", "/queue/mailbox-fence"), false);
  assert.equal(endpointAllowedForMode(
    "single_route", "DELETE", "/queue/mailbox-fence"), false);
  assert.equal(endpointAllowedForMode(
    "single_route", "POST", "/node/outstanding-check?x=1"), false);
});

test("fence verify: sealed + pins + counts, every mismatch holds", () => {
  const gatekeeper = {
    expectedFenceEpoch: 2, expectedSenderAgentId: SENDER,
    expectedIdempotencyKey: "pinned-1", expectedMessageId: "msg-1",
  };
  const status = (over = {}) => ({
    version: 1,
    fence: {
      recipientAgentId: IDS.recipientId, epoch: 2, state: "sealed",
      allowedSenderAgentId: SENDER, allowedIdempotencyKey: "pinned-1",
      consumedMessageId: "msg-1", expired: false, ...over.fence,
    },
    counts: { pending: 1, claimed: 0, deadLetter: 0, ...over.counts },
    snapshotAt: "2026-12-31T00:00:00.000Z",
  });
  assert.equal(verifyMailboxFence(status(), gatekeeper, IDS.recipientId).ok, true);
  for (const [over, code] of [
    [{ fence: { state: "open" } }, "mailbox_fence_not_sealed"],
    [{ fence: { epoch: 3 } }, "mailbox_fence_epoch_mismatch"],
    [{ fence: { allowedSenderAgentId: IDS.recipientId } },
      "mailbox_fence_sender_mismatch"],
    [{ fence: { allowedIdempotencyKey: "other" } },
      "mailbox_fence_idempotency_mismatch"],
    [{ fence: { consumedMessageId: "msg-2" } },
      "mailbox_fence_consumed_message_mismatch"],
    [{ fence: { expired: true } }, "mailbox_fence_expired"],
    [{ counts: { pending: 2 } }, "mailbox_fence_counts_not_exclusive"],
    [{ counts: { claimed: 1 } }, "mailbox_fence_counts_not_exclusive"],
    [{ counts: { pending: 0 } }, "mailbox_fence_counts_not_exclusive"],
  ]) {
    assert.equal(
      verifyMailboxFence(status(over), gatekeeper, IDS.recipientId).code,
      code);
  }
  assert.equal(verifyMailboxFence(null, gatekeeper, IDS.recipientId).ok, false);
  assert.equal(verifyMailboxFence(
    { version: 1, fence: null, counts: {} }, gatekeeper, IDS.recipientId).ok,
  false);
});

function gatekeeperSetup(t, ctx, entry, fenceOver = {}) {
  const env = {
    KANSO_RELAY_AGENT_TOKEN: "agent-token",
    KANSO_RELAY_NODE_TOKEN: "kn_node-token",
  };
  const cfg = validateRelayConfig({
    enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    registrationId: IDS.registrationId,
    gatekeeper: {
      runId: RUN, maxClaims: 1, expectedSenderAgentId: SENDER,
      expectedMessageId: entry.messageId, expectedFenceEpoch: 1,
      expectedIdempotencyKey: "pinned-1", expectedRouteEpoch: 2,
      sessionGeneration: 7, deadlineAt: "2026-12-31T00:00:00.000Z",
      budgetRoot: ctx.root,
    },
  }, env);
  ctx.relay.fence = {
    recipientAgentId: IDS.recipientId, epoch: 1, state: "sealed",
    allowedSenderAgentId: SENDER, allowedIdempotencyKey: "pinned-1",
    consumedMessageId: entry.messageId, expired: false,
    expiresAt: "2026-12-31T01:00:00.000Z",
    createdAt: ctx.clock.iso(), updatedAt: ctx.clock.iso(),
    ...fenceOver,
  };
  // Claim pin: sender must be the pinned sender.
  const fetchImpl = async (url, options) => {
    const res = await ctx.relay.fetch(url, options);
    if (!new URL(url).pathname.endsWith("/queue/claim")) return res;
    const body = await res.json();
    for (const m of body.messages ?? []) m.senderAgentId = SENDER;
    return { ...res, json: async () => body };
  };
  const client = new RelayClient(cfg, { fetchImpl, env });
  const gatekeeper = new ClaimGatekeeper({
    config: cfg.gatekeeper, recipientAgentId: IDS.recipientId,
    registrationId: IDS.registrationId,
    statePath: path.join(ctx.root, "gatekeeper.json"),
    now: ctx.clock.now,
  });
  ctx.restart({ cfg, client, gatekeeper });
  return { cfg, gatekeeper };
}

test("gatekeeper window: fence verified pre-claim, one claim acked", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  gatekeeperSetup(t, ctx, entry);
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("GET", "/queue/mailbox-fence"), 1);
  assert.equal(ctx.relay.count("POST", "/node/outstanding-check"), 1);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
});

test("fence mismatch holds pre-claim, budget unspent, zero claim", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  const { gatekeeper } = gatekeeperSetup(t, ctx, entry, { epoch: 9 });
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "mailbox_fence_epoch_mismatch");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
  assert.equal(gatekeeper.snapshot(), null);
});

test("outstanding > 0 blocks claim (G3 nonwaivable)", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.attempts.set("foreign-attempt", {
    id: "foreign-attempt", deliveryId: "foreign-delivery",
    commandId: "foreign-command", evidenceState: "admitted",
    closedAt: null,
  });
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "outstanding_attempts_present");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});

test("journal anchor regression blocks claim", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.hooks.beforeOutstanding = (body) => {
    ctx.relay.journalAnchor = {
      journalId: body.journalAnchor.journalId,
      lastSeq: body.journalAnchor.lastSeq + 5,
      lastHash: "a".repeat(64),
    };
  };
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "continuity_anchor_regressed");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});

test("thread hash mismatch blocks pre-claim; hash-bound evidence sends ref", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.providerThreadRef = "other-thread";
  const held = await ctx.composition.runOnce();
  assert.equal(held.state, "held");
  assert.equal(held.code, "evidence_thread_ref_misaligned");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);

  const ctx2 = setupComposition(t);
  ctx2.relay.seedMessage();
  ctx2.relay.providerThreadRef = "thread-1";
  const result = await ctx2.composition.runOnce();
  assert.equal(result.state, "acked");
  const evidence = [...ctx2.relay.evidence.values()][0];
  assert.equal(evidence.body.providerThreadRef, "thread-1");
  assert.equal(
    ctx2.composition.store.evidenceContext().evidenceThreadRef, "thread-1");
});

test("provenance mismatch blocks pre-claim", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.accountHomeIdentity = "other-home";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "provenance_mismatch:accountHomeIdentityHash");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});

test("defer response loss replays identical body once, settled", async (t) => {
  let rolloutCalls = 0;
  const ctx = setupComposition(t, {
    seam: {
      rollout: () => {
        rolloutCalls += 1;
        return rolloutCalls >= 3 ? { idle: false } : {};
      },
    },
  });
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.defer = "commit-drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "deferred");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  const deferCalls = ctx.relay.calls.filter((c) => c.path.endsWith("/defer"));
  assert.equal(deferCalls.length, 2);
  assert.deepEqual(deferCalls[0].body, deferCalls[1].body);
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
});

test("confirm conflict/mismatch holds canonical_pending, no ACK", async () => {
  const confirmer = new S1CanonicalConfirmer({
    client: {
      confirmDisposition: async () => ({
        deliveryId: "d1", attemptId: "a1", commandId: "c1",
        registrationId: "r1", claimLeaseId: "lease1",
        disposition: "denied", queueState: "pending",
        idempotentReplay: false,
      }),
    },
    store: { evidenceContext: () => null },
    providerSessionRef: "s",
    now: () => Date.now(),
  });
  const verdict = await confirmer.confirm({
    binding: {
      deliveryId: "d1", attemptId: "a1", commandId: "c1",
      registrationId: "r1", claimLeaseId: "lease1",
    },
    admissionId: null, disposition: "failed_before_effect",
    outcome: null, evidenceId: null, receiptRef: null,
    reasonCode: "admission_denied",
  });
  assert.equal(verdict, "unknown");
  assert.equal(confirmer.holdFor("c1").code, "confirm_result_unproven");
  assert.equal(confirmer.holdFor("c1").dispositionState, "denied");
});

test("ack lookup: acked+batch+ackedAt completes without re-ACK", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  const attempt = [...ctx.composition.sidecar.attempts().values()][0];
  const ackCalls = ctx.relay.count("POST", "/queue/ack");
  const verdict = await reconcileAckIntent(
    {
      commandId: attempt.commandId, entryId: entry.id,
      batchId: attempt.binding.claimLeaseId,
      journalId: ctx.composition.journal.journalId,
    },
    {
      client: ctx.client, store: ctx.composition.store,
      journalId: ctx.composition.journal.journalId, now: ctx.clock.now,
    });
  assert.equal(verdict.state, "acked");
  assert.equal(verdict.reconciled, true);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), ackCalls);
});

test("G7 crash after submit: restart digest-observe reconciles, one send", async (t) => {
  const receiptError = Object.assign(new Error("receipt_missing"), {
    code: "receipt_missing",
  });
  const ctx = setupComposition(t);
  let receiptReadable = false;
  const observe = ctx.seam.observeReceipt.bind(ctx.seam);
  ctx.seam.observeReceipt = async (args) => {
    if (!receiptReadable) throw receiptError;
    return observe(args);
  };
  const entry = ctx.relay.seedMessage();
  const first = await ctx.composition.runOnce();
  assert.equal(first.state, "held");
  assert.equal(first.disposition, "in_doubt");
  assert.equal(ctx.sendCount(), 1);
  const attempt = [...ctx.composition.sidecar.attempts().values()][0];
  const anchor = ctx.composition.store.receiptAnchorFor(attempt.commandId);
  assert.ok(anchor, "receipt anchor persisted before send");
  assert.equal(anchor.beforeRollout.rolloutId, "rollout-thread-1");
  // Restart with the receipt now readable: digest observe only.
  receiptReadable = true;
  ctx.restart();
  const recovered = await ctx.composition.runOnce();
  assert.equal(recovered.state, "idle");
  assert.equal(ctx.sendCount(), 1);
  // Recovery reconciled + ACKed; the second claim is the idle probe.
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 2);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
});

test("G7 anchor persist failure refuses before send, zero send", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.composition.store.retainReceiptAnchor = () => {
    throw Object.assign(new Error("disk_full"), { code: "disk_full" });
  };
  const result = await ctx.composition.runOnce();
  assert.equal(ctx.sendCount(), 0);
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "failed_before_effect");
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(fs.existsSync(ctx.stateStorePath), true);
});
