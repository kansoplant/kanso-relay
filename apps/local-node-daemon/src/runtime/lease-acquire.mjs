// Acquire-side reservation helpers (plan v0.7 §4/§9.4):
// grant validation against local account-reservation facts
// only, and bounded settlement of one exact reservation
// receipt. Split from lease.mjs for ES-21; LeaseOwnership
// owns the state, these are pure-ish functions over the
// injected reservation client. There is no Pool profile,
// no tkN/launcher pair and no Pool quota shape on this
// path: the grant names the selected accountId, its group,
// the durable reservation epoch and that account's home.
import { isNonEmptyString } from "./errors.mjs";

/**
 * Acquire failures that prove no reservation was created:
 * the local registry either creates the exclusive
 * reservation durably or refuses with one of these codes
 * before any reservation exists. Anything else (unknown
 * code, throw after creation) is ambiguous ownership and
 * must be reconciled, never assumed to mean "no
 * reservation". Replay is safe because the reservation
 * client is idempotent per launchId.
 */
export const DEFINITIVE_ACQUIRE_CODES = new Set([
  "account_group_claimable_locked", "account_group_unknown",
  "account_group_disabled", "no_eligible_account",
  "account_reserved", "binding_reserved", "duplicate_home",
  "duplicate_membership", "duplicate_provider_identity",
  "account_disabled",
  "account_quarantined", "account_login_required",
  "account_exhausted", "quota_unknown", "quota_stale",
  "quota_exhausted", "auth_required",
  "reconciliation_barrier", "account_home_identity_unresolved",
  "account_home_identity_mismatch", "operator_disabled",
  "account_group_authority_changed",
]);

/** Background reconciliation cadence for ambiguous acquires. */
export const RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

const validEpoch = (v) => Number.isSafeInteger(v) && v >= 1;

/**
 * Validation problem detail for a reservation grant, or
 * null. Checks reservation facts only: reservation id
 * (leaseId port name), token presence, the selected
 * accountId/groupId/home and the durable epoch against
 * expectations, expiry/renew window. On acquire
 * (`requireReservation`) every identity fact must be
 * present — a grant that does not name exactly which
 * account/home/epoch it reserved is settled, never
 * launched. On renew/activate, identity fields the client
 * sent must match the held reservation exactly; absent
 * fields are not proof and claimability then rests on the
 * bound quota observation.
 */
export function grantProblem(grant, { expectedLeaseId = null,
  expectedAccountId = null, expectedGroupId = null,
  expectedEpoch = null, requireToken = false, nowMs,
  requireReservation = false } = {}) {
  if (!grant || grant.ok === false) return "grant_invalid";
  // A grant the probe itself reports exhausted/auth-blocked
  // is never a usable right, whatever a later field claims.
  const status = grant.profileStatus ?? grant.status ?? null;
  if (status === "quota_exhausted" || status === "exhausted") {
    return "quota_exhausted";
  }
  if (status === "auth_required" || status === "login_required") {
    return "auth_required";
  }
  if (expectedLeaseId === null &&
      !isNonEmptyString(grant.leaseId)) return "lease_id_missing";
  if (grant.leaseId != null && !isNonEmptyString(grant.leaseId)) {
    return "lease_id_missing";
  }
  if (expectedLeaseId !== null && grant.leaseId != null &&
      grant.leaseId !== expectedLeaseId) return "lease_id_mismatch";
  if (requireToken && !isNonEmptyString(grant.token)) {
    return "token_missing";
  }
  const accountId = grant.accountId ?? null;
  const groupId = grant.groupId ?? null;
  const epoch = grant.epoch ?? null;
  const home = grant.home ?? null;
  if (requireReservation) {
    if (!isNonEmptyString(accountId)) return "account_id_missing";
    if (!isNonEmptyString(groupId)) return "group_id_missing";
    if (!validEpoch(epoch)) return "epoch_invalid";
    if (!isNonEmptyString(home)) return "home_missing";
  } else {
    if (accountId !== null && !isNonEmptyString(accountId)) {
      return "account_id_missing";
    }
    if (groupId !== null && !isNonEmptyString(groupId)) {
      return "group_id_missing";
    }
    if (epoch !== null && !validEpoch(epoch)) {
      return "epoch_invalid";
    }
    if (home !== null && !isNonEmptyString(home)) {
      return "home_missing";
    }
  }
  if (expectedAccountId !== null && accountId !== null &&
      accountId !== expectedAccountId) return "account_mismatch";
  if (expectedGroupId !== null && groupId !== null &&
      groupId !== expectedGroupId) return "group_mismatch";
  if (expectedEpoch !== null && epoch !== null &&
      epoch !== expectedEpoch) return "epoch_mismatch";
  // Selected home facts, when present, must name exactly
  // this grant's account/group/home (P1-6); absent facts
  // are refused by the supervisor on rotation.
  const facts = grant.homeFacts ?? null;
  if (facts !== null) {
    if (!facts || typeof facts !== "object" ||
        facts.accountId !== accountId ||
        facts.groupId !== groupId ||
        facts.codexHome !== home ||
        !isNonEmptyString(facts.homeIdentity) ||
        !isNonEmptyString(facts.accountHomeIdentity) ||
        !isNonEmptyString(facts.homeRef) ||
        !isNonEmptyString(facts.homeBareName) ||
        !isNonEmptyString(facts.canonicalHomeKey) ||
        !isNonEmptyString(facts.nativeHomeIdentity)) {
      return "account_home_identity_mismatch";
    }
  }
  if (!Number.isFinite(grant.expiresAtMs) ||
      grant.expiresAtMs <= nowMs ||
      !Number.isFinite(grant.renewAfterSeconds) ||
      grant.renewAfterSeconds <= 0 ||
      nowMs + grant.renewAfterSeconds * 1000 >= grant.expiresAtMs) {
    return "grant_invalid";
  }
  return null;
}

/**
 * Release one exact reservation receipt, bounded attempts
 * sharing one requestId so a lost release response replays
 * instead of double-releasing. `exitProof` is the
 * settlement proof ({verified:true} after verifyExit, or
 * {childCreated:false} when no child ever spawned); the
 * registry refuses an unproven release and quarantines.
 * True only on an exact positive receipt for that id.
 */
export async function settleReceipt(client, { leaseId, token },
  outcome, uuid, exitProof = { childCreated: false }) {
  if (!isNonEmptyString(leaseId) || !isNonEmptyString(token)) {
    return false;
  }
  const requestId = uuid();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await client.release(
        { leaseId, token, outcome, requestId, exitProof });
      if (res?.ok === true && res.leaseId === leaseId) return true;
    } catch { /* ambiguous: replay same requestId */ }
  }
  return false;
}

/**
 * Quota claim blocker for one observation, or null. The
 * observation must be bound to this exact reservation and
 * account; status "available" is primary, a percent is
 * additional (absent never blocks available; present
 * invalid/zero blocks). Without a status a valid percent
 * is required. Unknown/stale/exhausted/auth_required block.
 */
/** Longest quota observation validity any gate accepts. */
export const QUOTA_MAX_VALIDITY_MS = 600_000;

export function quotaClaimBlocker({ quotaRemainingPercent = null,
  quotaStatus = null, quotaObservedAtMs = null,
  quotaValidUntilMs = null, quotaLeaseId = null,
  quotaAccountId = null, expectedLeaseId = null,
  expectedAccountId = null } = {}, nowMs) {
  // An observation bound to another reservation/account is
  // not evidence for this reservation, however fresh.
  if (expectedLeaseId !== null &&
      quotaLeaseId !== expectedLeaseId) return "quota_unknown";
  if (expectedAccountId !== null &&
      quotaAccountId !== expectedAccountId) return "quota_unknown";
  const percentAbsent = quotaRemainingPercent === null ||
    quotaRemainingPercent === undefined;
  const percentValid = Number.isFinite(quotaRemainingPercent) &&
    quotaRemainingPercent >= 0 && quotaRemainingPercent <= 100;
  if (quotaStatus === null && !percentValid) return "quota_unknown";
  if (quotaStatus === "available" && !percentAbsent &&
      !percentValid) {
    return "quota_unknown";
  }
  // A stamped observation needs both bounds: observed time
  // and a validity end within the capped window. A validity
  // end far in the future does not make an old reading fresh.
  if ((quotaObservedAtMs === null) !==
      (quotaValidUntilMs === null)) {
    return "quota_unknown";
  }
  if (quotaObservedAtMs !== null &&
      (!Number.isFinite(quotaObservedAtMs) ||
       quotaObservedAtMs - nowMs > 5_000 ||
       !Number.isFinite(quotaValidUntilMs) ||
       quotaValidUntilMs <= quotaObservedAtMs ||
       quotaValidUntilMs - quotaObservedAtMs >
         QUOTA_MAX_VALIDITY_MS)) {
    return "quota_unknown";
  }
  if (quotaValidUntilMs !== null &&
      nowMs >= quotaValidUntilMs) {
    return "quota_stale";
  }
  if (quotaStatus === "quota_exhausted" ||
      quotaStatus === "exhausted") return "quota_exhausted";
  if (quotaStatus === "auth_required" ||
      quotaStatus === "login_required") return "auth_required";
  if (quotaStatus !== null && quotaStatus !== "available") {
    return "quota_unknown";
  }
  if (!percentAbsent && quotaRemainingPercent <= 0) {
    return "quota_exhausted";
  }
  return null;
}
