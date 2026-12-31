// Recovery before claim (contract §7). Journal + server state
// decide; loop state is never truth. One open attempt blocks the
// lane (canary concurrency 1): recovery resolves what it can prove
// (canonical resume, admitted-without-submit reconcile, ACK lookup)
// and otherwise returns the exact held disposition + reason code.
// It never resubmits and never claims.
//
// AC-01: settled/delivered is NOT done by itself. Until a proven
// ACK-completion marker bound to this journal + exact binding is
// durable in the state store, the attempt is pending ACK: recovery
// reconstructs the exact intent from the journal binding (crash or
// write failure between journal-settled and intent-write, or a lost
// state file, must not skip it), reconciles the server ACK, and
// only then may the lane claim new work.
import { Disposition, Reason, classifySidecarResult } from "./disposition.mjs";

const blocked = (disposition, code, commandId = null) =>
  ({ blocked: { disposition, code, commandId }, actions: [] });
const isNonEmptyString = (v) => typeof v === "string" && v !== "";

/** Exact ACK intent/completion binding for one journal attempt. */
export function ackBindingForAttempt(attempt, journalId) {
  const binding = attempt?.binding ?? {};
  return {
    commandId: attempt?.commandId ?? null,
    entryId: binding.deliveryId ?? null,
    batchId: binding.claimLeaseId ?? null,
    journalId: journalId ?? null,
  };
}

function settledDispositionOf(attempt) {
  return attempt.settledDisposition ?? attempt.canonicalDisposition ??
    attempt.disposition ?? null;
}

/**
 * Settled/delivered attempts lacking a proven ACK-completion marker
 * for this exact journal + binding, in journal order. Exported for
 * health: pending ACK is journal-derived, not intent-derived.
 */
export function pendingAckAttempts(attempts, store, journalId) {
  return attempts
    .filter((a) => a.lastTransition === "settled" &&
      settledDispositionOf(a) === "delivered")
    .map((attempt) => ({
      attempt, expected: ackBindingForAttempt(attempt, journalId),
    }))
    .filter(({ expected }) => !store.hasAckCompletion(expected));
}

/**
 * The journal itself must prove the reconstructed binding: every
 * record for the command carries the same delivery/claim lease, a
 * settled/delivered record exists, and no canonical record disagrees.
 */
function journalProvesAckBinding(journal, { attempt, expected }) {
  if (!isNonEmptyString(expected.commandId) ||
      !isNonEmptyString(expected.entryId) ||
      !isNonEmptyString(expected.batchId) ||
      !isNonEmptyString(expected.journalId)) return false;
  if (attempt.binding?.commandId !== expected.commandId) return false;
  let settledDelivered = false;
  for (const record of journal.allRecords) {
    if (record.commandId !== expected.commandId) continue;
    if (!record.binding ||
        record.binding.commandId !== expected.commandId ||
        record.binding.deliveryId !== expected.entryId ||
        record.binding.claimLeaseId !== expected.batchId) return false;
    if (record.transition === "canonical_confirmed" &&
        record.detail?.disposition !== "delivered") return false;
    if (record.transition === "settled") {
      if (record.detail?.disposition !== "delivered") return false;
      settledDelivered = true;
    }
  }
  return settledDelivered;
}

/**
 * Resolve one pending settled/delivered ACK. Returns null when the
 * completion marker is durable, or a blocked result. The existing
 * durable intent (when it is exactly this binding) is reconciled
 * first; a missing intent is reconstructed from the journal and
 * made durable before any server ACK call.
 */
async function resolvePendingAck(ctx, pending, actions) {
  const { expected } = pending;
  const commandId = expected.commandId;
  const hold = (code) => ({
    ...blocked(Disposition.ACK_UNKNOWN, code, commandId), actions,
  });
  if (!journalProvesAckBinding(ctx.journal, pending)) {
    return hold(Reason.ACK_BINDING_MISMATCH);
  }
  let intent = ctx.store.ackIntent();
  if (intent && !ctx.store.ackIntentMatches(expected)) {
    // A different durable intent owns the lane; never overwrite it
    // and never claim past it. Its own attempt is selected first by
    // the caller, so reaching here means it is unbound/conflicting.
    return hold(Reason.ACK_INTENT_CONFLICT);
  }
  if (!intent) {
    try {
      intent = ctx.store.setAckIntent({
        ...expected, recordedAtMs: ctx.now ? ctx.now() : null,
      });
    } catch (err) {
      actions.push("ack_intent_reconstruct_failed");
      return hold(err?.code ?? Reason.ACK_INTENT_WRITE_FAILED);
    }
    actions.push("ack_intent_reconstructed");
  }
  let verdict;
  try {
    verdict = await ctx.reconcileAckIntent(intent);
  } catch (err) {
    return hold(err?.code ?? "ack_unknown");
  }
  actions.push(`ack_reconcile:${verdict?.state ?? "unknown"}`);
  if (verdict?.state !== "acked") {
    return hold(verdict?.code ?? "ack_unknown");
  }
  if (!ctx.store.hasAckCompletion(expected)) {
    // ACK is proven server-side but completion is not durable yet
    // (crash/failure at completion/intent-clear): not done. Write
    // the marker now; failure keeps the lane blocked for retry.
    try {
      ctx.store.completeAck({
        ...expected, completedAtMs: ctx.now ? ctx.now() : null,
      });
    } catch (err) {
      actions.push("ack_completion_write_failed");
      return hold(err?.code ?? Reason.ACK_COMPLETION_WRITE_FAILED);
    }
    actions.push("ack_completion_recorded");
  }
  return null;
}

/**
 * A proven completion with a lingering matching intent (crash at
 * intent-clear) still blocks: the intent must be cleared durably
 * before a new claim, or the next intent-write would conflict.
 */
function clearProvenAckIntent(ctx, attempts, actions) {
  const intent = ctx.store.ackIntent();
  if (!intent) return null;
  const owner = attempts.find((a) => a.commandId === intent.commandId);
  if (!owner) return undefined; // unbound: handled by caller
  const expected = ackBindingForAttempt(owner, ctx.journal.journalId);
  if (!ctx.store.hasAckCompletion(expected)) return undefined;
  if (!ctx.store.ackIntentMatches(expected)) return undefined;
  try {
    ctx.store.completeAck({
      ...expected, completedAtMs: ctx.now ? ctx.now() : null,
    });
  } catch (err) {
    actions.push("ack_intent_clear_failed");
    return {
      ...blocked(
        Disposition.ACK_UNKNOWN,
        err?.code ?? Reason.ACK_COMPLETION_WRITE_FAILED,
        intent.commandId),
      actions,
    };
  }
  actions.push("ack_intent_cleared_after_completion");
  return null;
}

/** Record scoped continuity loss when store was lost (AC-01). */
export function markStoreContinuityLoss(journal, store) {
  if (store.existed) return;
  const commandIds = [...new Set(
    journal.allRecords.map((r) => r.commandId).filter(Boolean))];
  if (commandIds.length > 0) store.markContinuityLost(commandIds);
}

/**
 * ctx: {journal, sidecar, admission, canonical, store, now,
 *       grantDetail, expectedLeaseDetail, ackSettledDelivered,
 *       reconcileAckIntent}
 * Returns {blocked: null|{disposition,code,commandId}, actions[]}.
 */
export async function recoverOpenAttempts(ctx) {
  const actions = [];
  const storeExistedAtStart = ctx.store.existed;
  const initialCount = ctx.sidecar.attempts().size;
  const limit = 16 + initialCount * 4;
  for (let guard = 0; guard < limit; guard += 1) {
    const attempts = [...ctx.sidecar.attempts().values()];

    // Pending ACK first, before any open attempt or new claim: a
    // settled/delivered attempt without a proven completion marker
    // is pending even when no intent survived (AC-01).
    const pending = pendingAckAttempts(
      attempts, ctx.store, ctx.journal.journalId);
    if (pending.length > 0) {
      const intent = ctx.store.ackIntent();
      const selected = (intent &&
        pending.find((p) => ctx.store.ackIntentMatches(p.expected))) ??
        pending[0];
      const result = await resolvePendingAck(ctx, selected, actions);
      if (result) return result;
      continue;
    }
    const cleared = clearProvenAckIntent(ctx, attempts, actions);
    if (cleared) return cleared;
    if (ctx.store.ackIntent()) {
      // Intent bound to no settled/delivered journal attempt (or a
      // mismatched binding): fail closed, never ACK from the store
      // alone and never claim past it.
      return {
        ...blocked(
          Disposition.ACK_UNKNOWN, Reason.ACK_INTENT_UNBOUND,
          ctx.store.ackIntent().commandId),
        actions,
      };
    }

    const open = attempts.find((a) => a.lastTransition !== "settled");
    if (!open) return { blocked: null, actions };
    const commandId = open.commandId;

    if (ctx.journal.recovery.tornTailBytes > 0) {
      // A torn tail destroys the not-injected proof (contract §7).
      return { ...blocked(Disposition.IN_DOUBT, Reason.JOURNAL_TORN_TAIL, commandId), actions };
    }
    if ((!storeExistedAtStart ||
        ctx.store.continuityLostFor?.(commandId)) && open.grant &&
        ["delivered", "failed_before_effect", "reconciled_not_injected"]
          .includes(open.disposition)) {
      // Evidence payload may already be retained server-side under a
      // lost store; reminting observedAt would conflict (contract §7.2).
      return { ...blocked(Disposition.CANONICAL_PENDING, Reason.STATE_MISSING, commandId), actions };
    }

    const transitions = new Set(open.transitions);
    const inDoubt = open.lastTransition === "in_doubt" ||
      (open.lastTransition === "outcome_recorded" &&
        (open.outcome === "ambiguous" || open.outcome === "protocol_mismatch")) ||
      (transitions.has("inject_started") && !open.disposition);
    if (inDoubt) {
      // G7: digest-only receipt observe from the persisted anchor
      // before holding in_doubt. Exact match reconciles through
      // the existing path; no anchor/mismatch keeps the block.
      // Never resubmits, never mints a replacement permit.
      if (ctx.tryReceiptRecovery) {
        let recovered = null;
        try {
          recovered = await ctx.tryReceiptRecovery(open);
        } catch {
          recovered = null;
        }
        if (recovered?.settled) {
          actions.push("receipt_digest_reconciled");
          continue;
        }
        if (recovered?.result?.status === "canonical_pending") {
          const hold = ctx.canonical.holdFor(commandId) ?? null;
          const classified = classifySidecarResult(recovered.result, hold);
          return {
            ...blocked(classified.disposition, classified.code, commandId),
            actions,
          };
        }
      }
      return { ...blocked(Disposition.IN_DOUBT, open.reasonCode ?? "in_doubt", commandId), actions };
    }

    if (open.disposition && open.disposition !== "in_doubt") {
      // Canonical resume only: evidence replay / hold, never resubmit.
      let result;
      try {
        result = await ctx.sidecar.resumeCanonical(commandId);
      } catch (err) {
        return { ...blocked(Disposition.CANONICAL_PENDING, err?.code ?? "canonical_resume_failed", commandId), actions };
      }
      actions.push(`resume_canonical:${result.status}`);
      if (result.status === "settled" && result.disposition === "delivered") {
        let ack;
        try {
          ack = await ctx.ackSettledDelivered(open.binding);
        } catch (err) {
          return { ...blocked(Disposition.ACK_UNKNOWN, err?.code ?? "ack_unknown", commandId), actions };
        }
        actions.push(`ack_after_resume:${ack.state}`);
        if (ack.state !== "acked") {
          return { ...blocked(Disposition.ACK_UNKNOWN, ack.code ?? "ack_unknown", commandId), actions };
        }
        continue;
      }
      if (result.status === "settled") continue;
      const hold = ctx.canonical.holdFor(commandId) ??
        ctx.admission.holds.get(commandId) ?? null;
      const classified = classifySidecarResult(result, hold);
      return { ...blocked(classified.disposition, classified.code, commandId), actions };
    }

    // Pre-inject open attempt: intent / admission_unknown /
    // admission_granted with no inject_started (proven not injected
    // on an intact journal). Historical grant is reconciled, never
    // resumed into a submit after restart (contract §4.6).
    const lookup = await ctx.admission.lookupGrant(open.binding);
    if (lookup.kind === "unknown") {
      const disposition = open.grant
        ? Disposition.ADMITTED_WITHOUT_SUBMIT
        : Disposition.CANONICAL_PENDING;
      return { ...blocked(disposition, lookup.reasonCode, commandId), actions };
    }
    if (lookup.kind === "granted" && !open.grant) {
      // Journal the exact looked-up grant before reconciling, so the
      // evidence path has the admissionId the server committed.
      ctx.journal.append("admission_granted", open.binding, commandId, {
        ...ctx.grantDetail(lookup.grant),
        ...(open.expectedPoolLease
          ? ctx.expectedLeaseDetail(open.expectedPoolLease) : {}),
        recoveredByLookup: true,
      });
      actions.push("journal_recovered_grant");
    }
    let result;
    try {
      result = await ctx.sidecar.reconcileInDoubt(commandId, {
        kind: "proven_not_injected", serverConfirmed: true,
      });
    } catch (err) {
      return { ...blocked(Disposition.ADMITTED_WITHOUT_SUBMIT, err?.code ?? "reconcile_not_proven", commandId), actions };
    }
    actions.push(`reconcile_not_injected:${result.status}`);
    if (result.status === "settled") continue;
    const hold = ctx.canonical.holdFor(commandId) ?? null;
    const classified = classifySidecarResult(result, hold);
    return { ...blocked(classified.disposition, classified.code, commandId), actions };
  }
  return { ...blocked(Disposition.CANONICAL_PENDING, "recovery_iteration_limit"), actions };
}
