// Shared claim gate + serial delivery (plan v0.5 §6). One gate
// decides claimability everywhere: finalized active binding,
// live anchor/child, loaded-only thread, no in-flight or
// unresolved delivery, corroborated reservation, known quota. Busy
// or blocked work is deferred before claiming, never enqueued
// as speculative backlog; final gates recheck immediately
// before the turn frame; in_doubt uncertainty is persisted.
import { RuntimeCode, isNonEmptyString } from "./errors.mjs";
import { isClaimableState } from "./lifecycle.mjs";
import {
  classifyDeliveryOutcome, DeliveryOutcome, issueDeliveryGrant,
} from "./delivery.mjs";
import { bindingKey, saveMetadata } from "./supervisor-state.mjs";

export function persistDeliveryBlock(deps, state, code,
  turnId = null) {
  state.queue.blockBinding(bindingKey(state));
  try {
    saveMetadata(deps, state, { deliveryBlock: {
      code, turnId, atMs: deps.now() } });
  } catch { /* in-memory block still holds */ }
  deps.journal.append({ type: "delivery_blocked",
    launchId: state.record?.launchId ?? null, code, turnId });
}

function childLive(state) {
  if (!state.child) return false;
  try {
    if (typeof state.child.isAlive === "function") {
      return state.child.isAlive() === true;
    }
  } catch { return false; }
  return state.child.alive !== false;
}

export function gateBlocker(deps, state, ignoreBusy = false) {
  if (!state.record || !isClaimableState(state.record.state)) {
    return "not_active";
  }
  if (state.record.deliveryBlock ||
      state.queue.isBlocked(bindingKey(state))) {
    return "binding_blocked_in_doubt";
  }
  if (!ignoreBusy && state.queue.busy) return "delivery_in_flight";
  if (state.claimsStopped) return "claims_stopped";
  if (!state.anchorAlive ||
      state.connection?.isAlive?.() === false) {
    return "anchor_lost";
  }
  if (!childLive(state)) return "child_not_live";
  const threadId = state.record.accepted?.threadId;
  if (!threadId || !state.loadedThreadIds.has(threadId)) {
    return "thread_not_loaded";
  }
  if (!deps.registry.isClaimable(state.record.launchId)) {
    return "registry_not_claimable";
  }
  // quotaProvider: a stamped observation {status, percent,
  // observedAtMs, validUntilMs, leaseId, accountId} bound
  // to this exact reservation from the daemon quota probe.
  // A bare percent or unbound/unstamped value is unknown —
  // never synthesized fresh at gate time.
  const quota = deps.quotaProvider();
  if (!quota || typeof quota !== "object" ||
      !quota.leaseId || !quota.accountId ||
      !Number.isFinite(quota.observedAtMs) ||
      !Number.isFinite(quota.validUntilMs)) {
    return state.lease.claimBlocker(
      { quotaRemainingPercent: null, quotaStatus: "unknown" });
  }
  return state.lease.claimBlocker({
    quotaRemainingPercent: quota.percent ?? null,
    quotaStatus: quota.status ?? quota.profileStatus ?? null,
    quotaObservedAtMs: quota.observedAtMs,
    quotaValidUntilMs: quota.validUntilMs,
    quotaLeaseId: quota.leaseId, quotaAccountId: quota.accountId });
}

export async function refreshClaimReadiness(deps, state) {
  if (state.connection?.loadedThreads) {
    try {
      state.loadedThreadIds = new Set(
        await state.connection.loadedThreads());
    } catch {
      state.loadedThreadIds = new Set();
    }
  }
  return gateBlocker(deps, state);
}

const provenNotSubmitted = (extra) => Promise.resolve({
  ok: false, outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED,
  ...extra });

export function deliverMessage(deps, state,
  { text, validUntilMs } = {}) {
  if (!isNonEmptyString(text)) {
    return provenNotSubmitted(
      { code: RuntimeCode.INVALID_REQUESTED });
  }
  if (state.queue.busy) {
    return provenNotSubmitted({ deferred: true,
      code: RuntimeCode.DELIVERY_BUSY });
  }
  const blocker = gateBlocker(deps, state);
  if (blocker === "binding_blocked_in_doubt") {
    return Promise.resolve({ ok: false, blocker,
      code: RuntimeCode.BINDING_BLOCKED_IN_DOUBT,
      outcome: DeliveryOutcome.IN_DOUBT });
  }
  if (blocker) {
    return provenNotSubmitted(
      { code: RuntimeCode.NOT_CLAIMABLE, blocker });
  }
  return state.queue.enqueue(bindingKey(state), async () => {
    await refreshClaimReadiness(deps, state);
    const gate = gateBlocker(deps, state, true);
    if (gate) {
      return { ok: false, code: RuntimeCode.NOT_CLAIMABLE,
        blocker: gate,
        outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
    }
    const grant = issueDeliveryGrant(
      { validUntilMs, nowMs: deps.now() });
    if (!grant.ok) {
      return { ok: false, code: grant.code,
        outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
    }
    // Final gate + grant validity at the frame-write boundary.
    const finalGate = gateBlocker(deps, state, true);
    if (finalGate || deps.now() >= grant.grantValidUntilMs) {
      return { ok: false, code: RuntimeCode.NOT_CLAIMABLE,
        blocker: finalGate ?? "grant_expired",
        outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
    }
    if (!state.broker.beginSubmission()) {
      return { ok: false, code: "approval_broker_busy",
        outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
    }
    let started;
    try {
      started = await state.connection.turnStart({
        threadId: state.record.accepted.threadId, text,
        grantValidUntilMs: grant.grantValidUntilMs,
      });
    } catch {
      state.broker.abortSubmission();
      persistDeliveryBlock(deps, state, "turn_start_failed");
      return { ok: false, code: "turn_start_failed",
        outcome: classifyDeliveryOutcome({ frameForwarded: true }) };
    }
    if (started?.ok === false) {
      state.broker.abortSubmission();
      return { ok: false, code: "proven_not_submitted",
        outcome: classifyDeliveryOutcome({
          probeOkFalse: true,
          frameForwarded: started.frameForwarded === true }) };
    }
    const turnId = started?.turnId;
    if (!isNonEmptyString(turnId)) {
      state.broker.abortSubmission();
      persistDeliveryBlock(deps, state, "turn_unconfirmed");
      return { ok: false, code: "turn_unconfirmed",
        outcome: DeliveryOutcome.IN_DOUBT };
    }
    state.inFlightTurnId = turnId;
    state.broker.beginTurn(turnId); // flush buffered approvals
    try {
      const done = await state.connection.waitTurnCompleted(turnId);
      return { ok: done?.status === "completed", turnId,
        outcome: DeliveryOutcome.SUBMITTED,
        status: done?.status ?? "unknown" };
    } catch {
      persistDeliveryBlock(deps, state, "turn_completion_lost",
        turnId);
      return { ok: false, turnId, code: "turn_completion_lost",
        outcome: DeliveryOutcome.IN_DOUBT };
    } finally {
      state.broker.endTurn(turnId);
      state.inFlightTurnId = null;
    }
  });
}
