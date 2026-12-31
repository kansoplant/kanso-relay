// Readiness pre-check + claim handler (contract §3/§4.2): Pool /
// quota / busy are checked BEFORE claim so deferral does not burn
// attempt_count; the handler maps the validated claim to the exact
// AttemptBinding and runs one sidecar attempt. ACK intent is made
// durable before a delivered-settled outcome returns to the runner.
import {
  Disposition, Reason, classifySidecarResult, commandIdFor,
} from "./disposition.mjs";
import { wrapperRegistrationFor } from "./route.mjs";
import { runPreclaimGate } from "./preclaim-gate.mjs";
import { sha256HexOf } from "./receipt-anchor.mjs";
import { completeRunnerAck } from "./wiring.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

/** Claim -> AttemptBinding (contract §2); throws with reason code. */
export function bindingForClaim(
  { entry, message, batchId },
  { registration, nodeId, preclaim = null },
) {
  const a = entry.deliveryAttempt;
  const fail = (code) => {
    const err = new Error(code);
    err.code = code;
    throw err;
  };
  if (!a || a.registrationId !== registration.registrationId) {
    fail("claim_attempt_mismatch");
  }
  if (entry.recipientAgentId !== registration.recipientId) {
    fail("recipient_mismatch");
  }
  if (!UUID.test(nodeId ?? "")) fail(Reason.NODE_ID_MISSING);
  if (typeof message?.text !== "string") fail("claim_message_unreadable");
  // G5: claim provenance is server-bound; absent/mismatched holds
  // before handler/submit instead of falling back to local context.
  if (a.messageId !== entry.messageId || a.deliveryId !== entry.id ||
      a.nodeId !== nodeId ||
      a.registrationGeneration !== registration.registrationGeneration ||
      a.accountHomeIdentityHash !==
        sha256HexOf(registration.accountHomeIdentity) ||
      !Object.hasOwn(a, "providerThreadRefHash") ||
      (preclaim &&
        (a.providerThreadRefHash ?? null) !==
          preclaim.evidenceContext.providerThreadRefHash) ||
      (preclaim && a.routeEpoch !== preclaim.routeEpoch)) {
    fail("claim_provenance_mismatch");
  }
  return {
    recipientId: entry.recipientAgentId,
    messageId: entry.messageId,
    deliveryId: entry.id,
    attemptId: a.attemptId,
    attemptNo: a.attemptNo,
    nodeId,
    registrationId: a.registrationId,
    registrationGeneration: registration.registrationGeneration,
    sessionGeneration: a.sessionGeneration,
    routeEpoch: a.routeEpoch,
    claimLeaseId: batchId,
    providerThreadRef: registration.providerThreadRef,
    homeIdentityLocal: registration.homeIdentityLocal,
    accountHomeIdentity: registration.accountHomeIdentity,
    routeKind: registration.routeKind,
    commandId: commandIdFor(a.registrationId, a.attemptId),
    payloadDigest: `sha256:${a.payloadDigest}`,
    capabilityVersion: a.capabilityVersion,
  };
}

/**
 * Readiness/Pool pre-check before claim (R3). ctx: {deps,
 * registration, pool, wrapper, adapterError, evaluatePoolLease, now}.
 * `wrapper` is the CodexProductionAdapter; its verify applies the
 * exact expected-binding guard before the live thread check.
 * Returns {ready:true} | {deferred,code} | {held,code}.
 */
export async function checkReadiness(ctx) {
  const { deps, registration } = ctx;
  const held = (code) => ({ ready: false, held: true, code });
  const deferred = (code) => ({
    ready: false, deferred: true, disposition: Disposition.DEFERRED, code,
  });
  if (deps.cfg.recipientAgentId !== registration.recipientId ||
      (deps.cfg.registrationId &&
        deps.cfg.registrationId !== registration.registrationId)) {
    return held(Reason.REGISTRATION_MISMATCH);
  }
  if (!deps.cfg.registrationId) return held(Reason.S1_REGISTRATION_REQUIRED);
  if (!UUID.test(deps.nodeId ?? "")) return held(Reason.NODE_ID_MISSING);
  if (!isNonEmptyString(deps.providerSessionRef)) {
    return held(Reason.PROVIDER_SESSION_REF_MISSING);
  }
  if (!deps.localConfig) return held(Reason.LOCAL_CONFIG_MISSING);
  // AC-03 pre-claim gates, in order: the adapter must be composed
  // (exact expected binding present, native provenance qualified),
  // the native transport must actually be available, and the
  // external Pool authority must be wired. Missing/unqualified
  // native refuses native_unavailable before any claim; the
  // in-memory reference Pool never satisfies the Pool gate.
  if (!ctx.wrapper) return held(ctx.adapterError ?? Reason.NATIVE_UNAVAILABLE);
  if (ctx.wrapper.health?.().nativeAvailable !== true) {
    return held(Reason.NATIVE_UNAVAILABLE);
  }
  if (!ctx.pool) return held(Reason.POOL_UNAVAILABLE);
  if (!Number.isInteger(deps.expectedSessionGeneration)) {
    return held(Reason.POOL_SESSION_GENERATION_UNKNOWN);
  }
  const requirement = registration.poolLeaseRequirement;
  const request = {
    registrationId: registration.registrationId,
    registrationGeneration: registration.registrationGeneration,
    sessionGeneration: deps.expectedSessionGeneration,
    recipientId: registration.recipientId,
    homeRef: registration.homeRef,
    purpose: "pre_intent",
    expectedOwnership: requirement.ownership,
    expectedLeaseScope: requirement.leaseScope,
    expectedPoolLeaseRef: null,
    expectedFencingEpoch: null,
  };
  let poolResult;
  try {
    poolResult = await ctx.pool.check(request);
  } catch {
    return held("pool_lease_unknown");
  }
  const verdict = ctx.evaluatePoolLease(
    poolResult, request, ctx.now(), deps.minLeaseValidityMs ?? 5_000);
  if (verdict === "denied") {
    return deferred(`pool_denied:${poolResult.reasonCode ?? "denied"}`);
  }
  if (verdict !== "ok") return held(`pool_lease_${verdict}`);
  if (deps.quota) {
    let quota;
    try {
      quota = await deps.quota.check();
    } catch {
      return held("quota_unknown");
    }
    if (!quota?.ok) return deferred(quota?.reasonCode ?? "quota_not_ready");
  }
  const wrapperRegistration = wrapperRegistrationFor({
    registration,
    poolLease: {
      poolLeaseRef: poolResult.poolLeaseRef,
      fencingEpoch: poolResult.fencingEpoch,
      expiresAtMs: poolResult.expiresAtMs,
    },
    localConfig: deps.localConfig,
  });
  const observation = await ctx.wrapper.verify({
    registration: wrapperRegistration,
  });
  if (observation.outcome === "waiting") return deferred(observation.code);
  if (observation.outcome !== "ready") return held(observation.code);
  // Step E pre-claim gate, last before claim: fence verify
  // (gatekeeper windows), G3 outstanding=0 + anchor, G5
  // provenance, G6 evidence mode, dispositionGate. A hold here
  // is pre-claim: no claim, no submit, budget unspent.
  const preclaim = await runPreclaimGate({
    client: deps.client,
    cfg: deps.cfg,
    registration,
    nodeId: deps.nodeId,
    providerSessionRef: deps.providerSessionRef,
    journalAnchor: ctx.journalAnchor,
    store: ctx.store,
    ownerAcceptedGaps: deps.ownerAcceptedGaps,
  });
  if (!preclaim.ok) return held(preclaim.code);
  return { ready: true, preclaim };
}

/**
 * One claimed entry through the sidecar. ctx: {deps, registration,
 * sidecar, canonical, admission, store, keeper, payloads, now,
 * setOutcome}. Returns the runner settlement shape (§1.3).
 */
export async function runClaimedAttempt(claim, ctx) {
  const binding = bindingForClaim(claim, {
    registration: ctx.registration,
    nodeId: ctx.deps.nodeId,
    preclaim: ctx.preclaim ?? null,
  });
  ctx.payloads.set(binding.commandId, claim.message.text);
  ctx.keeper.start({
    batchId: claim.batchId,
    entryId: claim.entry.id,
    leasedUntilMs: Date.parse(claim.entry.leasedUntil),
  });
  let result;
  try {
    result = await ctx.sidecar.runAttempt(binding);
  } catch (err) {
    const code = err?.code === "attempt_already_journaled" ||
        err?.code === "command_id_conflict"
      ? Reason.DUPLICATE_COMMAND : err?.code ?? "handler_error";
    ctx.payloads.delete(binding.commandId);
    ctx.setOutcome({
      disposition: Disposition.CANONICAL_PENDING, code,
      commandId: binding.commandId,
    });
    return { status: "hold_unknown", code };
  }
  // Payload is never retained past the attempt run (contract §4.9).
  ctx.payloads.delete(binding.commandId);
  const hold = ctx.canonical.holdFor(binding.commandId) ??
    ctx.admission.holds.get(binding.commandId) ?? null;
  const classified = classifySidecarResult(result, hold);
  ctx.setOutcome({ ...classified, commandId: binding.commandId });
  if (classified.ackable) {
    // Ack intent durable BEFORE the runner ACKs (contract §4.10).
    // The journal already settled delivered, so an intent-write
    // failure/crash here must not ACK and must not look done:
    // hold ack_unknown; recovery reconstructs the exact intent
    // from the journal (no completion marker exists yet, AC-01).
    try {
      ctx.store.setAckIntent({
        commandId: binding.commandId,
        entryId: claim.entry.id,
        batchId: claim.batchId,
        journalId: ctx.journalId ?? null,
        recordedAtMs: ctx.now(),
      });
    } catch (err) {
      const code = err?.code ?? Reason.ACK_INTENT_WRITE_FAILED;
      ctx.setOutcome({
        disposition: Disposition.ACK_UNKNOWN, code,
        commandId: binding.commandId,
      });
      return { status: "hold_unknown", code };
    }
    return { status: "settled", disposition: "delivered" };
  }
  if (result.status === "settled") {
    // Canonical release already applied server-side; no ACK (§1.3).
    return {
      status: "settled_no_ack",
      disposition: result.disposition,
      code: "settled_no_ack",
    };
  }
  return { status: result.status, code: classified.code };
}

/**
 * Runner result -> composition result. Server ACK proven is only
 * locally done once the completion marker bound to this journal
 * is durable (AC-01); failure reports ack_unknown for recovery
 * lookup. ctx: {outcome, store, journalId, now, keeper}.
 */
export function translateRunResult(result, ctx) {
const outcome = ctx.outcome;
  if (result.state === "acked") {
    // Server ACK proven; locally done only once the completion
    // marker bound to this journal is durable (AC-01). Failure
    // or a missing/mismatched intent reports ack_unknown and
    // recovery reconciles by lookup before any new claim.
    const completed = completeRunnerAck({
      store: ctx.store, journalId: ctx.journalId,
      now: ctx.now, commandId: outcome?.commandId,
      entryId: result.entryId,
    });
    if (!completed) {
      return {
        state: "ack_unknown",
        disposition: Disposition.ACK_UNKNOWN,
        code: Reason.ACK_COMPLETION_WRITE_FAILED,
        entryId: result.entryId,
        commandId: outcome?.commandId ?? null,
      };
    }
    ctx.keeper.stop();
    return { ...result, disposition: Disposition.DELIVERED };
  }
  if (result.state === "ack_unknown" || result.state === "ack_missing") {
    return {
      state: "ack_unknown",
      disposition: Disposition.ACK_UNKNOWN,
      code: result.code ?? "ack_unknown",
      entryId: result.entryId,
    };
  }
  if (result.state === "held" && result.code === "settled_no_ack" && outcome) {
    ctx.keeper.stop();
    return {
      state: "settled",
      disposition: outcome.disposition,
      code: outcome.code,
      ack: "not_required",
      entryId: result.entryId,
      commandId: outcome.commandId,
    };
  }
  if (result.state === "held" && outcome) {
    return {
      ...result,
      state: outcome.disposition === Disposition.ACK_UNKNOWN
        ? "ack_unknown" : result.state,
      disposition: outcome.disposition,
      code: outcome.code,
      commandId: outcome.commandId,
    };
  }
  if (result.state === "idle") ctx.keeper.stop();
  return result;
}

