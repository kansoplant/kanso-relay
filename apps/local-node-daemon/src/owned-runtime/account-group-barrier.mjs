// Reconciliation barrier (plan v0.7 §9.1): an unsettled
// attempt belongs to its old launch/account and never moves
// when accounts rotate. The binding stops claiming until
// every old attempt settles with an exact, authoritative
// canonical receipt, or an Owner/Hanah-approved conditional
// handoff names the exact replacement account/epoch (and
// launch, when pre-named) for new work only. The old
// attempt is never replayed and inherits no
// thread/registration/grant.
//
// Process ownership and delivery ownership are separate:
// verified child exit releases only the reservation/lock
// (process ownership); the barrier attempt stays unresolved
// until reconciliation/handoff. Settlement therefore never
// deletes a reservation/lock on a bare receipt string —
// the registry checks exact attempt/launch/epoch/account,
// a structured receipt verified by the injected authority,
// and exit proof before any ownership record is removed.
// Pure functions over one group's registry state; the
// registry owns persistence, lock files and verifiers.
const isNonEmptyString = (v) => typeof v === "string" && v !== "";
const isEpoch = (v) => Number.isSafeInteger(v) && v >= 1;

/** Normalize a persisted barrier (legacy single-attempt
 * shape included) to {binding,state,attempts[],handoff}. */
export function normalizeBarrier(state, binding) {
  const barrier = state.barriers?.[binding];
  if (!barrier) return null;
  if (!Array.isArray(barrier.attempts)) {
    barrier.attempts = [{
      accountId: barrier.accountId ?? null,
      launchId: barrier.launchId ?? null,
      epoch: barrier.epoch ?? null,
      attemptId: barrier.attemptId ?? null,
      kind: barrier.attemptId ? "delivery" : "process",
      reservationId: barrier.reservationId ?? null,
      reason: barrier.reason ?? "settlement_unresolved",
      sinceMs: barrier.sinceMs ?? null,
      processOwnership: barrier.processOwnership ?? "held",
      exitVerified: barrier.exitVerified === true,
      childCreated: barrier.childCreated ?? null,
    }];
    delete barrier.accountId; delete barrier.launchId;
    delete barrier.epoch; delete barrier.attemptId;
    delete barrier.reservationId; delete barrier.reason;
    delete barrier.sinceMs;
  }
  barrier.binding = binding;
  barrier.state = barrier.state ?? "unresolved";
  barrier.handoff = barrier.handoff ?? null;
  return barrier;
}

export function barrierAttempts(state, binding) {
  return normalizeBarrier(state, binding)?.attempts ?? [];
}

/** Raise/refresh one unresolved attempt on the barrier.
 * A second uncertain attempt (e.g. on the handoff
 * replacement) is appended, never overwriting the first. */
export function raiseBarrier(state, reservation, reason,
  nowMs, attemptId = null) {
  const binding = reservation.binding;
  let barrier = normalizeBarrier(state, binding);
  if (!barrier) {
    barrier = state.barriers[binding] = {
      binding, state: "unresolved", attempts: [],
      handoff: null, sinceMs: nowMs,
    };
  }
  // No delivery attemptId: this is process-ownership
  // uncertainty only (crash / unverified exit). It clears
  // on verified exit release, unlike a delivery attempt,
  // which needs canonical reconciliation/handoff.
  const exactAttemptId = attemptId ??
    reservation.attemptId ??
    (reservation.launchId
      ? `process:${reservation.launchId}` : null);
  const kind = attemptId || reservation.attemptId
    ? "delivery" : "process";
  let attempt = barrier.attempts.find((a) =>
    (exactAttemptId && a.attemptId === exactAttemptId) ||
    (a.launchId === reservation.launchId &&
      a.accountId === reservation.accountId &&
      a.epoch === reservation.epoch &&
      (!exactAttemptId || !a.attemptId)));
  if (!attempt) {
    attempt = {
      accountId: reservation.accountId,
      launchId: reservation.launchId,
      epoch: reservation.epoch,
      attemptId: exactAttemptId, kind,
      reservationId: reservation.reservationId ?? null,
      reason, sinceMs: nowMs,
      processOwnership: "held", exitVerified: false,
      childCreated: reservation.childCreated ?? null,
    };
    barrier.attempts.push(attempt);
  } else {
    attempt.attemptId = exactAttemptId ?? attempt.attemptId;
    if (kind === "delivery") attempt.kind = "delivery";
    attempt.reservationId = reservation.reservationId ??
      attempt.reservationId;
    attempt.reason = reason;
    if (attempt.processOwnership === "released" &&
        reservation.state !== "unresolved") {
      attempt.processOwnership = "held";
      attempt.exitVerified = false;
    }
    attempt.childCreated = reservation.childCreated ??
      attempt.childCreated;
  }
  // Any unresolved attempt blocks the binding outright; a
  // prior handoff no longer authorizes new claims until it
  // is re-approved over the full attempt set.
  barrier.state = "unresolved";
  return barrier;
}

/** Record verified process-ownership release on attempts
 * matching one reservation; delivery stays unresolved. */
export function markBarrierProcessReleased(state, reservation,
  exitProof, nowMs) {
  const barrier = normalizeBarrier(state, reservation.binding);
  if (!barrier) return null;
  for (const attempt of barrier.attempts) {
    if (attempt.launchId === reservation.launchId &&
        attempt.accountId === reservation.accountId &&
        attempt.epoch === reservation.epoch) {
      attempt.processOwnership = "released";
      attempt.exitVerified = exitProof?.verified === true;
      attempt.childCreated = reservation.childCreated ?? null;
      attempt.processReleasedAtMs = nowMs;
    }
  }
  // Process-only attempts settle on this verified exit;
  // delivery attempts remain unresolved (see header).
  barrier.attempts = barrier.attempts.filter((a) =>
    !(a.kind === "process" &&
      a.launchId === reservation.launchId &&
      a.accountId === reservation.accountId &&
      a.epoch === reservation.epoch));
  if (barrier.attempts.length === 0 &&
      barrier.state === "unresolved") {
    delete state.barriers[reservation.binding];
    return null;
  }
  // A clean handoff-claimed launch that retires consumes
  // the one conditional handoff: the old attempts return to
  // unresolved and the next replacement needs a fresh
  // settlement/handoff, never a silent second rotation.
  if (barrier.state === "handoff_claimed" &&
      barrier.handoff?.claimedLaunchId ===
        reservation.launchId &&
      !barrier.attempts.some(
        (a) => a.launchId === reservation.launchId)) {
    barrier.previousHandoff = barrier.handoff;
    barrier.handoff = null;
    barrier.state = "unresolved";
  }
  return barrier;
}

/** Barrier blocker for new claims on a binding, or null.
 * Exact account/launch/epoch are required to pass a
 * handoff; a generic (unnamed) claim never passes. */
export function barrierBlockerIn(state, binding,
  { accountId = null, launchId = null, epoch = null } = {}) {
  const barrier = normalizeBarrier(state, binding);
  if (!barrier) return null;
  if (barrier.state === "unresolved") {
    return "reconciliation_barrier";
  }
  const h = barrier.handoff;
  if (!h) return "reconciliation_barrier";
  if (barrier.state === "handoff_approved") {
    const matches = accountId === h.toAccountId &&
      (h.toLaunchId === null || launchId === h.toLaunchId) &&
      (epoch === null || epoch === h.toEpoch);
    return matches ? null : "reconciliation_barrier";
  }
  if (barrier.state === "handoff_claimed") {
    const matches = accountId === h.toAccountId &&
      launchId === h.claimedLaunchId &&
      epoch === h.toEpoch;
    return matches ? null : "reconciliation_barrier";
  }
  return "reconciliation_barrier";
}

const exactAttempt = (a) => a &&
  isNonEmptyString(a.attemptId) &&
  isNonEmptyString(a.launchId) &&
  isNonEmptyString(a.accountId) && isEpoch(a.epoch);

function findExactAttempt(barrier, args) {
  if (!exactAttempt(args)) return null;
  return barrier.attempts.find((a) =>
    a.attemptId === args.attemptId &&
    a.launchId === args.launchId &&
    a.accountId === args.accountId &&
    a.epoch === args.epoch) ?? null;
}

const verifiedBy = (verify, payload, context) => {
  if (typeof verify !== "function") return false;
  try {
    const verdict = verify(payload, context);
    return verdict === true || verdict?.ok === true;
  } catch { return false; }
};

/**
 * Validate canonical settlement of one exact attempt.
 * The receipt must be a structured canonical record naming
 * the same binding/attempt/launch/epoch/account and pass
 * the injected authoritative verifier; a bare nonempty
 * string, an omitted attemptId, or an unverified receipt
 * settles nothing. Exit/process proof is checked by the
 * registry before this attempt is removed.
 */
export function validateBarrierSettlement(state, binding,
  args = {}, verifyReceipt = null) {
  const barrier = normalizeBarrier(state, binding);
  if (!barrier) {
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }
  const attempt = findExactAttempt(barrier, args);
  const receipt = args.receipt;
  if (!attempt || !receipt || typeof receipt !== "object" ||
      receipt.kind !== "canonical_reconciliation" ||
      !isNonEmptyString(receipt.receiptId) ||
      !isNonEmptyString(receipt.authority) ||
      receipt.binding !== binding ||
      receipt.attemptId !== attempt.attemptId ||
      receipt.launchId !== attempt.launchId ||
      receipt.accountId !== attempt.accountId ||
      receipt.epoch !== attempt.epoch ||
      !["settled", "acknowledged", "proven_not_submitted"]
        .includes(receipt.outcome)) {
    return { ok: false, code: "reconciliation_receipt_mismatch" };
  }
  if (!verifiedBy(verifyReceipt, receipt,
      { binding, attempt: { ...attempt } })) {
    return { ok: false,
      code: "reconciliation_receipt_unverified" };
  }
  return { ok: true, attempt, receipt };
}

/** Remove one settled attempt; barrier dies with the last. */
export function removeBarrierAttempt(state, binding, attempt) {
  const barrier = normalizeBarrier(state, binding);
  if (!barrier) return null;
  barrier.attempts = barrier.attempts.filter(
    (a) => a !== attempt);
  if (barrier.attempts.length === 0) {
    delete state.barriers[binding];
    return null;
  }
  barrier.state = "unresolved";
  barrier.handoff = null;
  return barrier;
}

function attemptSetOf(args) {
  if (Array.isArray(args.attempts)) return args.attempts;
  if (args.attemptId || args.launchId) {
    return [{ attemptId: args.attemptId,
      launchId: args.launchId ?? args.fromLaunchId,
      accountId: args.accountId ?? args.fromAccountId,
      epoch: args.epoch ?? args.fromEpoch }];
  }
  return null;
}

// Exact bijection over (attemptId, launchId, accountId,
// epoch) tuples (P1-R2-3): duplicates, missing or extra
// entries on either side reject, so an approval naming
// [one, one] can never widen to cover attempt two.
const attemptKey = (a) => [a.attemptId, a.launchId,
  a.accountId, a.epoch].join("\u0000");

function sameAttemptSet(barrier, named) {
  if (!Array.isArray(named) ||
      named.length !== barrier.attempts.length ||
      !barrier.attempts.every(exactAttempt) ||
      !named.every(exactAttempt)) {
    return false;
  }
  const barrierKeys = barrier.attempts.map(attemptKey);
  const namedKeys = named.map(attemptKey);
  return new Set(barrierKeys).size === barrierKeys.length &&
    new Set(namedKeys).size === namedKeys.length &&
    namedKeys.every((k) => barrierKeys.includes(k)) &&
    barrierKeys.every((k) => namedKeys.includes(k));
}

/**
 * Validate + apply an Owner/Hanah conditional handoff.
 * Exact old attempt set, exact replacement account/epoch
 * (launch exact when pre-named, otherwise claimed
 * atomically by the first replacement reservation), every
 * old process ownership already released on verified exit,
 * and a structured approval passing the injected verifier.
 */
export function approveHandoffIn(state, binding, args = {},
  nowMs, verifyApproval = null) {
  const barrier = normalizeBarrier(state, binding);
  if (!barrier || barrier.state !== "unresolved") {
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }
  const approval = args.approval;
  const named = attemptSetOf(args);
  const toLaunchId = args.toLaunchId ?? null;
  const shapeOk = isNonEmptyString(args.toAccountId) &&
    isEpoch(args.toEpoch) &&
    (toLaunchId === null || isNonEmptyString(toLaunchId)) &&
    isNonEmptyString(args.reason) &&
    isNonEmptyString(args.approvedBy) &&
    sameAttemptSet(barrier, named) &&
    !barrier.attempts.some(
      (a) => a.accountId === args.toAccountId) &&
    approval && typeof approval === "object" &&
    approval.kind === "conditional_handoff" &&
    isNonEmptyString(approval.approvalId) &&
    approval.binding === binding &&
    approval.toAccountId === args.toAccountId &&
    (approval.toLaunchId ?? null) === toLaunchId &&
    approval.toEpoch === args.toEpoch &&
    approval.approvedBy === args.approvedBy &&
    sameAttemptSet(barrier, attemptSetOf(approval));
  if (!shapeOk) {
    return { ok: false, code: "handoff_invalid" };
  }
  if (barrier.attempts.some(
      (a) => a.processOwnership !== "released")) {
    return { ok: false, code: "handoff_process_ownership_held" };
  }
  if (!verifiedBy(verifyApproval, approval,
      { binding, attempts: barrier.attempts.map(
        (a) => ({ ...a })) })) {
    return { ok: false, code: "handoff_approval_unverified" };
  }
  const first = barrier.attempts[0];
  barrier.state = "handoff_approved";
  barrier.handoff = {
    fromAccountId: first.accountId,
    fromLaunchId: first.launchId,
    fromEpoch: first.epoch,
    attempts: barrier.attempts.map((a) => ({
      attemptId: a.attemptId, launchId: a.launchId,
      accountId: a.accountId, epoch: a.epoch })),
    toAccountId: args.toAccountId,
    toLaunchId, toEpoch: args.toEpoch,
    claimedLaunchId: null,
    reason: args.reason, approvedBy: args.approvedBy,
    approvalId: approval.approvalId,
    approvedAtMs: nowMs,
    oldAttemptDisposition: "quarantined_not_replayed",
  };
  return { ok: true, barrier };
}

/** Claim an approved handoff for the exact replacement
 * reservation being created; one launch, ever. */
export function claimBarrierHandoff(state, binding,
  { accountId, launchId, epoch }, nowMs) {
  const barrier = normalizeBarrier(state, binding);
  if (!barrier || barrier.state !== "handoff_approved") {
    return { ok: false, code: "reconciliation_barrier" };
  }
  const h = barrier.handoff;
  if (accountId !== h.toAccountId || epoch !== h.toEpoch ||
      (h.toLaunchId !== null && launchId !== h.toLaunchId)) {
    return { ok: false, code: "reconciliation_barrier" };
  }
  barrier.state = "handoff_claimed";
  h.claimedLaunchId = launchId;
  h.claimedAtMs = nowMs;
  return { ok: true, barrier };
}
