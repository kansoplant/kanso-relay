// Durable machine delivery hold (PR #136 P1-R3-1): the
// delivery-ownership half of a binding claim, kept apart
// from process ownership in the machine catalog. Verified
// child exit deletes only the process (reservation) claim;
// an unresolved delivery attempt (in_doubt/ack_unknown)
// keeps this hold standing across every disjoint config
// until that exact attempt settles canonically. An exact
// conditional handoff in the same registry may supersede
// the hold for its named replacement reserve, but does not
// delete it: the old attempt is still unresolved, so a
// later clean release of the replacement must not reopen
// the binding to a foreign config. Pruning never touches
// a hold — reservation absence, owner death and publish
// grace are process-ownership facts, not delivery proof.
// Pure record logic over the catalog object; the catalog
// owns persistence and the mutation lock.
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);
const isNonEmptyString = (v) =>
  typeof v === "string" && v !== "";
const isEpoch = (v) => Number.isSafeInteger(v) && v >= 1;

const attemptKey = (a) => [a.attemptId, a.launchId,
  a.accountId, a.epoch, a.stateRoot].join("\u0000");

function validateAttempt(attempt) {
  if (!isPlain(attempt) ||
      !isNonEmptyString(attempt.attemptId) ||
      !isNonEmptyString(attempt.launchId) ||
      !isNonEmptyString(attempt.accountId) ||
      !isEpoch(attempt.epoch) ||
      !isNonEmptyString(attempt.stateRoot)) {
    fail("account_machine_catalog_claim_invalid");
  }
}

/** Delivery attempts of one registry barrier, named with
 * the registry (stateRoot/group) that owns reconciliation.
 * Process-only attempts are excluded: verified exit alone
 * settles those, so they never raise a delivery hold. */
export function holdAttemptsFromBarrier(barrier, group) {
  if (!isPlain(barrier) || !Array.isArray(barrier.attempts)) {
    return [];
  }
  return barrier.attempts
    .filter((a) => a?.kind === "delivery")
    .map((a) => ({
      attemptId: a.attemptId, launchId: a.launchId,
      accountId: a.accountId, epoch: a.epoch,
      reservationId: a.reservationId ?? null,
      groupId: group.groupId, stateRoot: group.stateRoot,
      reason: a.reason ?? "delivery_in_doubt",
      sinceMs: a.sinceMs ?? null,
    }));
}

/** True when a referenced registry state still carries an
 * unresolved delivery barrier for `binding` (legacy
 * single-attempt shape included). A pre-hold binding claim
 * referencing such a state is never stale, however absent
 * its reservation, dead its owner, or old its publish. */
export function stateHasDeliveryBarrier(state, binding) {
  const barrier = state?.barriers?.[binding];
  if (!isPlain(barrier)) return false;
  if (Array.isArray(barrier.attempts)) {
    return barrier.attempts.some((a) => a?.kind === "delivery" ||
      (isNonEmptyString(a?.attemptId) &&
        !a.attemptId.startsWith("process:")));
  }
  return isNonEmptyString(barrier.attemptId) &&
    !barrier.attemptId.startsWith("process:");
}

/** Upsert exact attempts into the binding's hold. Returns
 * true when the catalog changed. Attempts from another
 * registry for the same binding are retained alongside:
 * settlement/handoff in one registry never clears another
 * registry's unresolved delivery. */
export function raiseDeliveryHoldIn(catalog, binding,
  attempts, nowMs) {
  if (!isNonEmptyString(binding) ||
      !Array.isArray(attempts) || attempts.length === 0) {
    fail("account_machine_catalog_claim_invalid");
  }
  attempts.forEach(validateAttempt);
  catalog.deliveryHolds ??= {};
  const existing = catalog.deliveryHolds[binding];
  // A malformed existing hold fails closed: raising a new
  // attempt must never overwrite/erase it.
  if (existing !== undefined &&
      (!isPlain(existing) ||
        !Array.isArray(existing.attempts))) {
    fail("account_machine_catalog_invalid");
  }
  const held = isPlain(existing) ? existing.attempts : [];
  const keys = new Set(held.map(attemptKey));
  let changed = !isPlain(existing);
  for (const attempt of attempts) {
    if (keys.has(attemptKey(attempt))) continue;
    held.push({ ...attempt });
    keys.add(attemptKey(attempt));
    changed = true;
  }
  if (changed) {
    catalog.deliveryHolds[binding] = {
      binding, attempts: held,
      raisedAtMs: isPlain(existing)
        ? existing.raisedAtMs ?? nowMs : nowMs,
      updatedAtMs: nowMs,
    };
  }
  return changed;
}

/** Remove one exact settled attempt from the hold; the
 * hold dies only with its last attempt, so settling one
 * of several unresolved attempts never reopens the
 * binding. Returns true when the catalog changed. */
export function settleDeliveryHoldIn(catalog, binding,
  { attemptId, launchId, accountId, epoch }) {
  const hold = catalog.deliveryHolds?.[binding];
  if (!isPlain(hold) || !Array.isArray(hold.attempts)) {
    return false;
  }
  const kept = hold.attempts.filter((a) =>
    !(a.attemptId === attemptId &&
      a.launchId === launchId &&
      a.accountId === accountId && a.epoch === epoch));
  if (kept.length === hold.attempts.length) return false;
  if (kept.length === 0) {
    delete catalog.deliveryHolds[binding];
  } else {
    hold.attempts = kept;
  }
  return true;
}

/** Whether `hold` blocks a reserve claim. The one pass is
 * an exact conditional handoff in the same registry:
 * supersede approved there AND every held attempt belongs
 * to that registry's stateRoot. A malformed/empty hold
 * fails closed rather than reopening the binding. */
export function deliveryHoldBlocks(hold,
  { allowSupersede = false, stateRoot = null } = {}) {
  if (hold === undefined || hold === null) return false;
  if (!isPlain(hold) || !Array.isArray(hold.attempts) ||
      hold.attempts.length === 0) return true;
  return !(allowSupersede && isNonEmptyString(stateRoot) &&
    hold.attempts.every((a) => a?.stateRoot === stateRoot));
}
