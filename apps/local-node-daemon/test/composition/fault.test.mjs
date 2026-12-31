// Composition fault matrix (contract §4/§7): crash and response
// loss at admission/evidence/ACK, lease expiry and permission
// revoke before submit, duplicate command, post-claim deferral and
// in_doubt. Send count is asserted 0 or 1 exactly in every case.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { setupComposition } from "./harness.mjs";

test("admission response loss after commit: lookup resumes, one grant, one send", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.admission = "commit-drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/admission"), 1);
  assert.equal(ctx.relay.count("GET", "/admission"), 3); // lookup + gate + final gate
  const attempt = [...ctx.relay.attempts.values()][0];
  assert.equal(attempt.evidenceState, "accepted_to_session");
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
});

test("admission loss before commit: lookup proves none, same-command resume", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.dropNext.admission = "drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/admission"), 2);
  const grants = [...ctx.relay.attempts.values()]
    .filter((a) => a.admissionId);
  assert.equal(grants.length, 1);
});

test("evidence response loss: byte-identical replay, one evidence record", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.evidence = "commit-drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/evidence"), 2);
  assert.equal(ctx.relay.evidence.size, 1);
  const bodies = ctx.relay.calls
    .filter((c) => c.path.includes("/evidence")).map((c) => c.body);
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
});

test("ACK response loss after commit: ack_unknown, restart lookup reconciles", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.ack = "commit-drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "ack_unknown");
  assert.equal(result.disposition, "ack_unknown");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  ctx.restart();
  const second = await ctx.composition.runOnce();
  // Recovery proves ACK landed, clears intent, then idle (no resend).
  assert.equal(second.state, "idle");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 1);
  assert.equal(ctx.composition.store.ackIntent(), null);
});

test("ACK loss before commit: lookup proves claimed, one lookup-gated re-ACK", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.ack = "drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "ack_unknown");
  assert.equal(ctx.relay.entries.get(entry.id).status, "claimed");
  ctx.restart();
  const second = await ctx.composition.runOnce();
  assert.equal(second.state, "idle");
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 2);
  assert.equal(ctx.sendCount(), 1);
});

test("claim response loss: held unknown, no duplicate claim/inject", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  ctx.relay.dropNext.claim = "commit-drop";
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "relay_outcome_unknown");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.entries.get(entry.id).status, "claimed");
  // Lease still live: next run cannot claim the same entry again.
  const second = await ctx.composition.runOnce();
  assert.equal(second.state, "idle");
  assert.equal(ctx.sendCount(), 0);
  // After lease expiry the not-admitted attempt closes server-side
  // and a fresh attempt delivers exactly once.
  ctx.clock.advance(301_000);
  const third = await ctx.composition.runOnce();
  assert.equal(third.state, "acked");
  assert.equal(ctx.sendCount(), 1);
});

test("crash after admission, before submit: recovery reconciles, then delivers", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  const originalCheck = ctx.pool.check.bind(ctx.pool);
  ctx.pool.check = async (request) => {
    if (request.purpose === "recheck") {
      ctx.composition.journal.simulateCrashForTest();
      throw new Error("simulated crash");
    }
    return originalCheck(request);
  };
  const crashed = await ctx.composition.runOnce();
  assert.equal(crashed.state, "held");
  assert.equal(ctx.sendCount(), 0);
  ctx.pool.check = originalCheck;
  ctx.restart();
  const recovered = await ctx.composition.runOnce();
  // Recovery reconciles admitted-without-submit (evidence refused,
  // queue released with backoff); entry not yet retryable -> idle.
  assert.equal(recovered.state, "idle");
  assert.equal(ctx.sendCount(), 0);
  const first = [...ctx.relay.attempts.values()][0];
  assert.equal(first.evidenceState, "refused_before_inject");
  ctx.clock.advance(31_000);
  const delivered = await ctx.composition.runOnce();
  assert.equal(delivered.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
});

test("lease expiry before submit: aborted confirm settles, zero send", async (t) => {
  let rolloutCalls = 0;
  const ctx = setupComposition(t, {
    seam: {
      rollout: () => {
        rolloutCalls += 1;
        return {};
      },
    },
  });
  // Advance past the 300s claim lease during gate preflight (the
  // second rollout observation: readiness is the first).
  const originalRollout = ctx.seam.rolloutState.bind(ctx.seam);
  ctx.seam.rolloutState = async (args) => {
    const snapshot = await originalRollout(args);
    if (rolloutCalls === 2) ctx.clock.advance(301_000);
    return snapshot;
  };
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  // G2: aborted_before_effect confirm releases pending, no ACK.
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "proven_not_submitted");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(ctx.relay.count("POST", "/disposition-confirm"), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
});

test("permission revoke during wrapper await: final gate refuses, zero send", async (t) => {
  let rolloutCalls = 0;
  const ctx = setupComposition(t, {
    seam: { rollout: () => { rolloutCalls += 1; return {}; } },
  });
  const originalRollout = ctx.seam.rolloutState.bind(ctx.seam);
  ctx.seam.rolloutState = async (args) => {
    const snapshot = await originalRollout(args);
    // Third observation is inside wrapper submit, after the sidecar
    // gate: revoke now so only the final gate can catch it.
    if (rolloutCalls === 3) ctx.relay.registrationActive = false;
    return snapshot;
  };
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(ctx.sendCount(), 0);
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "failed_before_effect");
  assert.equal(result.ack, "not_required");
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  const attempt = [...ctx.relay.attempts.values()][0];
  assert.equal(attempt.evidenceState, "refused_before_inject");
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
});

test("post-claim busy: defer settles deferred, no ACK, zero send", async (t) => {
  let rolloutCalls = 0;
  const ctx = setupComposition(t, {
    seam: {
      rollout: () => {
        rolloutCalls += 1;
        // Ready at readiness + gate preflight, busy at submit verify.
        return rolloutCalls >= 3 ? { idle: false } : {};
      },
    },
  });
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  // G1: defer releases pending and restores attempt_count, no ACK.
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "deferred");
  assert.equal(result.ack, "not_required");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(ctx.relay.count("POST", "/defer"), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
});

test("duplicate command: admission denied confirm settles, zero send", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.hooks.beforeAdmission = (body) => {
    // Another attempt already owns this commandId server-side.
    ctx.relay.attempts.set("foreign-attempt", {
      id: "foreign-attempt", deliveryId: "foreign",
      commandId: body.commandId, evidenceState: "admitted",
      admissionId: "foreign-admission",
    });
  };
  const result = await ctx.composition.runOnce();
  // G2: denied confirm records the denial, entry stays claimed.
  assert.equal(result.state, "settled");
  assert.equal(result.disposition, "failed_before_effect");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(ctx.relay.count("POST", "/disposition-confirm"), 1);
});

test("in_doubt: never resubmits across restart; operator receipt reconciles", async (t) => {
  const ctx = setupComposition(t, {
    seam: {
      sendError: new Error("connection lost after possible send"),
      // No receipt exists: digest observe must not fabricate one.
      receiptError: Object.assign(new Error("receipt_missing"), {
        code: "receipt_missing",
      }),
    },
  });
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.disposition, "in_doubt");
  assert.equal(ctx.sendCount(), 1);
  ctx.relay.seedMessage("second message must not jump the lane");
  ctx.restart();
  const second = await ctx.composition.runOnce();
  assert.equal(second.state, "held");
  assert.equal(second.disposition, "in_doubt");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  // Operator exact-receipt proof exits in_doubt -> evidence -> ACK.
  const attempt = [...ctx.composition.sidecar.attempts().values()][0];
  const reconciled = await ctx.composition.operatorReconcile(
    attempt.commandId,
    {
      kind: "exact_receipt",
      evidenceId: `ev:${attempt.commandId}`,
      receiptRef: "event-1",
    });
  assert.equal(reconciled.state, "acked");
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.sendCount(), 1);
});

test("revoked node: holds for operator path, no credential fallback", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.relay.nodeRevoked = true;
  const result = await ctx.composition.runOnce();
  // Pre-claim outstanding-check (node auth) surfaces the revoke
  // before any claim; no credential fallback, operator path.
  assert.equal(result.state, "held");
  assert.equal(result.code, "registration_revoked");
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  ctx.restart();
  const second = await ctx.composition.runOnce();
  assert.equal(second.state, "held");
  assert.equal(second.code, "registration_revoked");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});

test("missing anchor: held missing_journal_or_anchor, never claims", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.composition.close();
  fs.rmSync(ctx.anchorPath);
  const { createComposition } = await import(
    "../../src/composition/index.mjs");
  const held = createComposition({ ...ctx.deps });
  const result = await held.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "missing_journal_or_anchor");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});
