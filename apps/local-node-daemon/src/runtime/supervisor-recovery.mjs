// Restart recovery/reconciliation (finding: single supervisor).
// A new supervisor never mints, acquires or spawns past a prior
// launch whose ownership is unproven: blocking priors are
// persisted `unresolved` first, and settle only on explicit
// external evidence that the child exited and the lease is
// settled. The lifetime lock is taken over only on proven
// prior-owner death (registry.recoverLock).
import { randomUUID } from "node:crypto";
import { RuntimeCode, fail } from "./errors.mjs";
import {
  LifecycleState as S, transitionRecord, isBlockingPriorRecord,
} from "./lifecycle.mjs";
import { intendedTerminalFor } from "./supervisor-state.mjs";
import {
  DEFINITIVE_ACQUIRE_CODES, isPoolProfile, settleReceipt,
} from "./lease-acquire.mjs";

export function markPriorUnresolved(deps, prior) {
  const settlement = { unresolved: true,
    intendedTerminal: intendedTerminalFor(prior),
    reason: prior.settlement?.reason ??
      "prior_launch_unreconciled",
    child: prior.child ?? null,
    lease: prior.lease ?? prior.settlement?.lease ?? null,
    unresolvedAcquire:
      prior.settlement?.unresolvedAcquire ?? null,
    rejectedLease: prior.settlement?.rejectedLease ?? null,
    attempts: prior.settlement?.attempts ?? 0,
    sinceMs: prior.settlement?.sinceMs ?? deps.now() };
  const updated = prior.state === S.UNRESOLVED
    ? { ...prior, settlement, updatedAtMs: deps.now() }
    : transitionRecord(prior, S.UNRESOLVED, { settlement },
        deps.now());
  deps.registry.saveLaunch(updated, deps.now());
  return updated;
}

/** Blocking priors, marked unresolved; empty means safe to mint. */
export function reconcilePriorLaunches(deps) {
  const priors = deps.registry.listLaunches()
    .filter(isBlockingPriorRecord);
  for (const prior of priors) markPriorUnresolved(deps, prior);
  return priors;
}

/**
 * Settle one prior rejected/ambiguous lease without its
 * token (never persisted): inspect the exact profile — our
 * lease gone only on factual evidence Pool currently names
 * a different/no lease on that exact observed profile — or
 * replay the ambiguous acquire on its requestId and release
 * the materialized lease with the replayed token. Only
 * pre-spawn priors (no child) qualify; anything unproven
 * stays blocking. True only on proof.
 *
 * Availability-for-claim (`status`) is not the evidence
 * here: a genuine release inspects as status unknown (the
 * expected lease no longer holds the profile) with
 * rawStatus available and leaseId null, and that exact
 * no-lease record must settle. Conversely a wrong observed
 * profile, an unknown raw status, a stale-marked record or
 * an invalid observation never proves settlement, whatever
 * leaseId it names. The client's explicit observationValid
 * is re-checked field by field, never trusted alone.
 */
export async function attemptRejectedLeaseSettlement(deps, prior) {
  const settlement = prior.settlement ?? {};
  const rejected = settlement.rejectedLease ?? null;
  const unresolved = settlement.unresolvedAcquire ?? null;
  if (prior.child || (!rejected && !unresolved)) return false;
  const client = deps.leaseClient;
  if (rejected) {
    if (!isPoolProfile(rejected.profile) ||
        typeof client?.profile !== "function") return false;
    try {
      if (typeof client.refresh === "function") {
        await client.refresh();
      }
      const inspected = await client.profile(rejected.profile,
        { leaseId: rejected.leaseId });
      if (!inspected || inspected.observationValid !== true ||
          inspected.profile !== rejected.profile ||
          inspected.stale === true ||
          inspected.leaseId === rejected.leaseId) {
        return false;
      }
      // A probe time Pool sent must be neither future-dated
      // beyond bounded skew nor ancient; missing probe facts
      // block quota, not factual lease absence.
      const probe = inspected.lastProbeAtMs;
      if (probe != null && (!Number.isFinite(probe) ||
          probe - deps.now() > 5_000 ||
          deps.now() - probe > 600_000)) {
        return false;
      }
      if (inspected.leaseId === null) {
        // Exact fresh no-lease evidence: the profile is
        // free, exhausted or auth-blocked, but in every
        // case our rejected lease is not held.
        return ["available", "quota_exhausted",
          "auth_required"].includes(inspected.rawStatus) &&
          inspected.leasePhase == null;
      }
      // A different lease now holds the exact profile in a
      // live phase: ours is gone. Unknown status/phase or a
      // malformed lease identity proves nothing.
      return typeof inspected.leaseId === "string" &&
        inspected.leaseId !== "" &&
        ["in_use", "available"].includes(inspected.rawStatus) &&
        ["reserved", "active"].includes(inspected.leasePhase);
    } catch { return false; }
  }
  if (!unresolved?.requestId ||
      typeof client?.acquire !== "function") return false;
  const requested = prior.requested ?? {};
  try {
    const grant = await client.acquire({
      agentId: requested.agentId, accountId: requested.accountId,
      launchId: prior.launchId,
      profileId: requested.profileId ?? null,
      homeIdentity: requested.homeIdentity,
      requestId: unresolved.requestId });
    if (!grant?.leaseId || !grant?.token) return false;
    return await settleReceipt(client, grant, "launch_failed",
      randomUUID);
  } catch (err) {
    return DEFINITIVE_ACQUIRE_CODES.has(err?.code);
  }
}

/**
 * Startup recovery under the lifetime lock, before mint/
 * acquire: blocking priors that are only a rejected/
 * ambiguous lease get one bounded settlement attempt;
 * proven ones settle to their intended terminal, the rest
 * stay unresolved and block (assertNoBlockingPriors).
 */
export async function recoverRejectedPriors(deps) {
  const settled = [];
  for (const prior of deps.registry.listLaunches()) {
    if (!isBlockingPriorRecord(prior)) continue;
    if (!prior.settlement?.rejectedLease &&
        !prior.settlement?.unresolvedAcquire) continue;
    const unresolved = markPriorUnresolved(deps, prior);
    if (!await attemptRejectedLeaseSettlement(deps, unresolved)) {
      continue;
    }
    const terminal = intendedTerminalFor(unresolved);
    deps.registry.saveLaunch(transitionRecord(unresolved,
      terminal, { settlement: { unresolved: false,
        reconciled: true, intendedTerminal: terminal,
        unresolvedAcquire: null, rejectedLease: null,
        reason: "rejected_lease_reconciled" } },
      deps.now()), deps.now());
    settled.push(prior.launchId);
  }
  if (settled.length > 0) {
    deps.journal.append(
      { type: "rejected_lease_recovery", settled });
  }
  return settled;
}

export async function recoverSupervisor(deps, state,
  { priorSupervisorDead = false, reconcile = null } = {}) {
  if (state.record) {
    return { ok: false, code: RuntimeCode.INVALID_REQUESTED,
      blocking: [state.record.launchId] };
  }
  if (!state.lock) {
    state.lock = deps.registry.recoverLock(
      { priorOwnerDead: priorSupervisorDead });
  }
  const blocking = [];
  const reconciled = [];
  for (const prior of deps.registry.listLaunches()) {
    if (!isBlockingPriorRecord(prior)) continue;
    const unresolved = markPriorUnresolved(deps, prior);
    let settled = false;
    if (reconcile) {
      try {
        const verdict = await reconcile(structuredClone(unresolved));
        settled = verdict?.childExited === true &&
          verdict?.leaseSettled === true &&
          (!unresolved.settlement?.unresolvedAcquire ||
            verdict?.unresolvedAcquireSettled === true) &&
          (!unresolved.settlement?.rejectedLease ||
            verdict?.rejectedLeaseSettled === true ||
            verdict?.leaseSettled === true);
      } catch { settled = false; }
    }
    if (!settled && !unresolved.child) {
      settled = await attemptRejectedLeaseSettlement(
        deps, unresolved);
    }
    if (settled) {
      const terminal = intendedTerminalFor(unresolved);
      deps.registry.saveLaunch(transitionRecord(unresolved,
        terminal, { settlement: { unresolved: false,
          reconciled: true, intendedTerminal: terminal,
          unresolvedAcquire: null, rejectedLease: null,
          reason: "recovered" } }, deps.now()), deps.now());
      reconciled.push(prior.launchId);
    } else {
      blocking.push(prior.launchId);
    }
  }
  deps.journal.append({ type: "recovery", blocking, reconciled });
  return { ok: blocking.length === 0, blocking, reconciled };
}

export function assertNoBlockingPriors(deps) {
  const priors = reconcilePriorLaunches(deps);
  if (priors.length > 0) {
    // Lock stays held so recover() can reconcile on this object.
    fail(RuntimeCode.PRIOR_LAUNCH_UNRESOLVED,
      priors.map((p) => p.launchId).join(","));
  }
}
