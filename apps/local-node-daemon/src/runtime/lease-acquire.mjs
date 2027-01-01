// Acquire-side lease helpers (PR #133 finding 5): grant
// validation against Pool facts only, and bounded settlement
// of one exact ownership receipt. Split from lease.mjs for
// ES-21; LeaseOwnership owns the state, these are pure-ish
// functions over the injected client.
import { isNonEmptyString } from "./errors.mjs";

export const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;
export const isPoolProfile = (v) =>
  typeof v === "string" && PROFILE_PATTERN.test(v);

/**
 * Strict Pool profile/launcher pair (slice A finding 2):
 * profile exactly tkN (no tk-sim/tk03/whitespace variants),
 * launcherProfile a positive safe integer N with canonical
 * decimal form equal to the profile suffix. Problem or null.
 */
export function profilePairProblem(profile, launcherProfile) {
  if (!isPoolProfile(profile)) return "profile_invalid";
  if (!Number.isSafeInteger(launcherProfile) ||
      launcherProfile <= 0) {
    return "launcher_profile_invalid";
  }
  if (profile.slice(2) !== String(launcherProfile)) {
    return "profile_launcher_mismatch";
  }
  return null;
}

/**
 * Acquire failures that prove no lease was created; anything
 * else (timeout, response loss, 5xx, unknown code) is
 * ambiguous ownership and must be reconciled, never assumed
 * to mean "no lease".
 */
export const DEFINITIVE_ACQUIRE_CODES = new Set([
  "pool_not_configured", "no_eligible_profile",
  "pool_auth_failed", "pool_not_found",
]);

/** Background reconciliation cadence for ambiguous acquires. */
export const RECONCILE_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

/**
 * Validation problem detail for a grant, or null. Checks
 * Pool facts only: leaseId, token presence, Pool-chosen
 * profile against the daemon's expectation and its launcher
 * pair, expiry/renew window. No binding/epoch echo exists in
 * the real Pool API, so none is required or trusted.
 */
export function grantProblem(grant, { expectedLeaseId = null,
  expectedProfile = null, requireToken = false, nowMs,
  requireProfilePair = false } = {}) {
  if (!grant || grant.ok === false) return "grant_invalid";
  // A grant Pool itself reports exhausted/auth-blocked is
  // never a usable right, whatever a later field claims.
  const status = grant.profileStatus ?? grant.status ?? null;
  if (status === "quota_exhausted" || status === "auth_required") {
    return status;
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
  if (expectedProfile !== null && !isPoolProfile(expectedProfile)) {
    return "profile_invalid";
  }
  const profile = grant.profile ?? null;
  const launcher = grant.launcherProfile ?? null;
  if (requireProfilePair) {
    // Acquire: the pair must be present and exactly tkN/N;
    // a malformed pair is settled, never launched.
    const pair = profilePairProblem(profile, launcher);
    if (pair) return pair;
  } else {
    // Renew/activate: identity fields Pool actually sent must
    // match this lease exactly. Absent fields are not proof
    // (the real renew body may omit them); claimability then
    // rests on the bound profile inspection, never on an
    // identity synthesized from the request.
    if (profile !== null && !isPoolProfile(profile)) {
      return "profile_invalid";
    }
    if (launcher !== null) {
      const pair = profilePairProblem(
        profile ?? expectedProfile, launcher);
      if (pair) return pair;
    }
  }
  if (expectedProfile !== null && profile !== null &&
      profile !== expectedProfile) {
    return "profile_mismatch";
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
 * Release one exact receipt (leaseId + token), bounded
 * attempts sharing one requestId so a lost release response
 * replays instead of double-releasing. True only on an exact
 * positive receipt for that leaseId.
 */
export async function settleReceipt(client, { leaseId, token },
  outcome, uuid) {
  if (!isNonEmptyString(leaseId) || !isNonEmptyString(token)) {
    return false;
  }
  const requestId = uuid();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await client.release(
        { leaseId, token, outcome, requestId });
      if (res?.ok === true && res.leaseId === leaseId) return true;
    } catch { /* ambiguous: replay same requestId */ }
  }
  return false;
}

/**
 * Quota claim blocker for one observation, or null. Real
 * Pool quota is profile status: quotaStatus "available" is
 * primary, a percent Pool sent is additional (absent never
 * blocks available; present invalid/zero blocks). Without a
 * status (injected percent seam) a valid percent is
 * required. Unknown/stale/exhausted/auth_required block.
 */
/** Longest quota observation validity any gate accepts. */
export const QUOTA_MAX_VALIDITY_MS = 600_000;

export function quotaClaimBlocker({ quotaRemainingPercent = null,
  quotaStatus = null, quotaObservedAtMs = null,
  quotaValidUntilMs = null, quotaLeaseId = null,
  quotaProfile = null, expectedLeaseId = null,
  expectedProfile = null } = {}, nowMs) {
  // An observation bound to another lease/profile is not
  // evidence for this lease, however fresh or positive.
  if (expectedLeaseId !== null &&
      quotaLeaseId !== expectedLeaseId) return "quota_unknown";
  if (expectedProfile !== null &&
      quotaProfile !== expectedProfile) return "quota_unknown";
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
  if (quotaStatus === "quota_exhausted") return "quota_exhausted";
  if (quotaStatus === "auth_required") return "auth_required";
  if (quotaStatus !== null && quotaStatus !== "available") {
    return "quota_unknown";
  }
  if (!percentAbsent && quotaRemainingPercent <= 0) {
    return "quota_exhausted";
  }
  return null;
}
