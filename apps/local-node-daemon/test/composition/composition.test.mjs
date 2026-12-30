// Composition happy path, pre-claim deferral, concurrency and
// unit-level contract checks (disposition v1).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupComposition } from "./harness.mjs";
import {
  DISPOSITION_STATES, classifySidecarResult, commandIdFor,
} from "../../src/composition/disposition.mjs";
import { CompositionStateStore } from "../../src/composition/state-store.mjs";
import { LeaseKeeper } from "../../src/composition/lease-keeper.mjs";

test("delivered: claim->admission->permit submit->evidence->settled->ACK", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage("hello simulated");
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "acked");
  assert.equal(result.disposition, "delivered");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 1);
  assert.deepEqual(ctx.transitions(), [
    "journal_initialized", "intent_prepared", "admission_granted",
    "inject_started", "outcome_recorded", "canonical_confirmed", "settled",
  ]);
  const evidence = [...ctx.relay.evidence.values()];
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].body.kind, "accepted_to_session");
  assert.equal(ctx.composition.store.ackIntent(), null);
  assert.equal(ctx.composition.health().attemptsOpen, 0);
});

test("idle queue: no claim effect, no send", async (t) => {
  const ctx = setupComposition(t);
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "idle");
  assert.equal(ctx.sendCount(), 0);
});

test("pre-claim busy defers without burning attempt or ACK", async (t) => {
  const ctx = setupComposition(t, { seam: { rollout: { idle: false } } });
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "deferred");
  assert.equal(result.disposition, "deferred");
  assert.equal(result.code, "thread_busy");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
  assert.equal(ctx.sendCount(), 0);
});

test("pre-claim quota deferral does not claim", async (t) => {
  const ctx = setupComposition(t, {
    deps: { quota: { check: async () => ({ ok: false, reasonCode: "quota_low" }) } },
  });
  const entry = ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "deferred");
  assert.equal(result.code, "quota_low");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
  assert.equal(ctx.sendCount(), 0);
});

test("pool denied pre-claim defers; pool unknown holds", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.pool.script = (request) => ({
    kind: "denied", registrationId: request.registrationId,
    homeRef: request.homeRef, reasonCode: "quota_exhausted",
  });
  let result = await ctx.composition.runOnce();
  assert.equal(result.state, "deferred");
  assert.match(result.code, /^pool_denied:/);
  ctx.pool.script = (request) => ({
    kind: "unknown", registrationId: request.registrationId,
    homeRef: request.homeRef, reasonCode: "pool_down",
  });
  result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});

test("missing providerSessionRef holds before claim", async (t) => {
  const ctx = setupComposition(t, { deps: { providerSessionRef: null } });
  ctx.relay.seedMessage();
  const result = await ctx.composition.runOnce();
  assert.equal(result.state, "held");
  assert.equal(result.code, "canonical_provider_session_ref_missing");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});

test("concurrent runOnce is single-flight (concurrency 1)", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = setupComposition(t, { seam: { sendGate: gate } });
  ctx.relay.seedMessage();
  const first = ctx.composition.runOnce();
  // Let the first run reach the send gate.
  for (let i = 0; i < 50 && ctx.sendCount() === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(ctx.sendCount(), 1);
  const second = await ctx.composition.runOnce();
  assert.equal(second.state, "held");
  assert.equal(second.code, "composition_busy");
  release();
  const result = await first;
  assert.equal(result.state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
});

test("disposition registry is the frozen v1 state set", () => {
  assert.deepEqual([...DISPOSITION_STATES], [
    "delivered", "deferred", "denied", "proven_not_submitted",
    "failed_before_effect", "admitted_without_submit",
    "evidence_pending", "canonical_pending", "in_doubt", "ack_unknown",
  ]);
  const a = commandIdFor("reg-1", "attempt-1");
  assert.equal(a, commandIdFor("reg-1", "attempt-1"));
  assert.notEqual(a, commandIdFor("reg-1", "attempt-2"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(
    classifySidecarResult({ status: "settled", disposition: "delivered" }).ackable,
    true);
  assert.equal(
    classifySidecarResult(
      { status: "canonical_pending", disposition: "deferred" },
      { code: "canonical_disposition_unmappable:deferred", dispositionState: "deferred" },
    ).disposition,
    "deferred");
  assert.equal(
    classifySidecarResult(
      { status: "canonical_pending", disposition: "delivered" },
      { code: "evidence_outcome_unknown", evidencePending: true },
    ).disposition,
    "evidence_pending");
});

test("state store: evidence conflict never overwrites; corrupt fails closed", async (t) => {
  const ctx = setupComposition(t);
  const storePath = path.join(ctx.root, "store.json");
  const store = new CompositionStateStore(storePath);
  const evidence = {
    evidenceId: "ev:1", kind: "refused_before_inject",
    admissionId: "a", commandId: "c", registrationId: "r",
    sessionGeneration: 1, routeEpoch: 1, providerKind: "codex",
    providerSessionRef: "s", providerThreadRef: null,
    accountHomeIdentity: "h", payloadDigest: "0".repeat(64),
    observedAt: "2026-12-29T00:00:00.000Z",
    outcomeDetailCode: "x", sideEffect: "none",
  };
  assert.equal(store.retainEvidence(evidence).ok, true);
  assert.equal(store.retainEvidence(evidence).replay, true);
  const conflict = store.retainEvidence({
    ...evidence, observedAt: "2026-12-29T00:01:00.000Z",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "evidence_conflict");
  assert.equal(
    new CompositionStateStore(storePath).evidenceFor("ev:1").evidence.observedAt,
    evidence.observedAt);
  fs.writeFileSync(storePath, "{not json");
  assert.throws(
    () => new CompositionStateStore(storePath),
    (err) => err.code === "composition_state_corrupt");
});

test("state store persist: r+ fsync before rename; fsync failure fails closed", async (t) => {
  // Windows cannot flush a read-only handle, so the tmp file must
  // be fsynced via "r+" and strictly before the rename; if that
  // fsync fails, nothing is renamed or published in memory.
  // Directory fsync stays POSIX-only.
  const ctx = setupComposition(t);
  const intent = {
    commandId: "c1", entryId: "e1", batchId: "b1", journalId: "j1",
  };
  const orig = { open: fs.openSync, fsync: fs.fsyncSync, rename: fs.renameSync };
  const events = [];
  fs.openSync = (p, flags, ...rest) => {
    const fd = orig.open(p, flags, ...rest);
    if (String(p).includes(".tmp-")) events.push(`open:${flags}`);
    return fd;
  };
  fs.fsyncSync = (fd) => { events.push("fsync"); return orig.fsync(fd); };
  fs.renameSync = (a, b) => { events.push("rename"); return orig.rename(a, b); };
  const storePath = path.join(ctx.root, "store-fsync.json");
  try {
    new CompositionStateStore(storePath).setAckIntent(intent);
  } finally {
    Object.assign(fs, {
      openSync: orig.open, fsyncSync: orig.fsync, renameSync: orig.rename,
    });
  }
  assert.ok(!events.includes("open:r"), events.join(","));
  assert.ok(events.indexOf("open:r+") < events.indexOf("fsync"));
  assert.ok(events.indexOf("fsync") < events.indexOf("rename"));
  assert.equal(
    new CompositionStateStore(storePath).ackIntent().commandId, "c1");

  const failPath = path.join(ctx.root, "store-fsync-fail.json");
  const failing = new CompositionStateStore(failPath);
  let renamed = false;
  fs.fsyncSync = () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM" });
  };
  fs.renameSync = (...a) => { renamed = true; return orig.rename(...a); };
  try {
    assert.throws(() => failing.setAckIntent(intent), /EPERM/);
  } finally {
    Object.assign(fs, { fsyncSync: orig.fsync, renameSync: orig.rename });
  }
  assert.equal(renamed, false);
  assert.equal(failing.ackIntent(), null);
  assert.equal(fs.existsSync(failPath), false);
});

test("lease keeper: bounded renewals, validated response, exhaustion", async (t) => {
  const ctx = setupComposition(t);
  const entry = ctx.relay.seedMessage();
  const claim = await ctx.client.claimOne();
  const keeper = new LeaseKeeper({
    client: ctx.client, now: ctx.clock.now,
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
    maxRenewals: 1, holdDeadlineMs: 60_000,
  });
  keeper.start({
    batchId: claim.batchId, entryId: entry.id,
    leasedUntilMs: Date.parse(claim.leasedUntil),
  });
  const first = await keeper.renewOnce();
  assert.equal(first.ok, true);
  assert.equal(ctx.relay.entries.get(entry.id).renewalCount, 1);
  const second = await keeper.renewOnce();
  assert.equal(second.ok, false);
  assert.equal(second.code, "lease_renewal_exhausted");
  keeper.stop();
});

test("disabled and shadow never claim through the composition", async (t) => {
  const ctx = setupComposition(t);
  ctx.relay.seedMessage();
  ctx.deps.cfg = { ...ctx.cfg, enabled: false };
  // Rebuild with disabled cfg through restart overrides.
  ctx.restart({ cfg: ctx.deps.cfg });
  assert.equal((await ctx.composition.runOnce()).state, "disabled");
  ctx.restart({ cfg: { ...ctx.cfg, mode: "shadow" } });
  const shadow = await ctx.composition.runOnce();
  assert.equal(shadow.state, "held");
  assert.equal(shadow.code, "shadow_pending_observation_blocked");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.relay.count("GET", "/queue"), 0);
  assert.equal(ctx.sendCount(), 0);
});
