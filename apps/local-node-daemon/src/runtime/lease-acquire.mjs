// Acquire-side lease helpers (PR #133 finding 5): grant
// validation against Pool facts only, and bounded settlement
// of one exact ownership receipt. Split from lease.mjs for
// ES-21; LeaseOwnership owns the state, these are pure-ish
// functions over the injected client.
import { isNonEmptyString } from "./errors.mjs";

const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;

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
  expectedProfile = null, requireToken = false, nowMs } = {}) {
  if (!grant || grant.ok === false) return "grant_invalid";
  if (!isNonEmptyString(grant.leaseId)) return "lease_id_missing";
  if (expectedLeaseId !== null &&
      grant.leaseId !== expectedLeaseId) return "lease_id_mismatch";
  if (requireToken && !isNonEmptyString(grant.token)) {
    return "token_missing";
  }
  const profile = grant.profile ?? null;
  if (expectedLeaseId === null && !isNonEmptyString(profile)) {
    return "profile_missing";
  }
  if (profile !== null && !isNonEmptyString(profile)) {
    return "profile_invalid";
  }
  if (expectedProfile !== null && profile !== null &&
      profile !== expectedProfile) {
    return "profile_mismatch";
  }
  const launcher = grant.launcherProfile ?? null;
  if (launcher !== null &&
      (!Number.isSafeInteger(launcher) || launcher <= 0)) {
    return "launcher_profile_invalid";
  }
  if (isNonEmptyString(profile) && PROFILE_PATTERN.test(profile) &&
      profile.slice(2) !== String(launcher)) {
    return "profile_launcher_mismatch";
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
export function quotaClaimBlocker({ quotaRemainingPercent = null,
  quotaStatus = null, quotaObservedAtMs = null,
  quotaValidUntilMs = null } = {}, nowMs) {
  const percentAbsent = quotaRemainingPercent === null ||
    quotaRemainingPercent === undefined;
  const percentValid = Number.isFinite(quotaRemainingPercent) &&
    quotaRemainingPercent >= 0 && quotaRemainingPercent <= 100;
  if (quotaStatus === null && !percentValid) return "quota_unknown";
  if (quotaStatus === "available" && !percentAbsent &&
      !percentValid) {
    return "quota_unknown";
  }
  if (quotaObservedAtMs !== null &&
      (!Number.isFinite(quotaObservedAtMs) ||
       quotaObservedAtMs - nowMs > 5_000)) {
    return "quota_unknown";
  }
  if (quotaValidUntilMs !== null &&
      (!Number.isFinite(quotaValidUntilMs) ||
       nowMs >= quotaValidUntilMs)) {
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
