// Quota observation seam for the Slice B probe (plan v0.7
// §5/§9.3/§9.4). Slice A ships no probe and no fake quota:
// without a qualified probe every observation is unknown and
// the claim path stays locked (claimable=false). Slice B
// supplies `probe(account)` performing the read-only
// `account/rateLimits/read` on that account's own home under
// its probe/reservation lock, returning the snapshot shape
// documented in account-groups.mjs (accountId,
// providerIdentityHash, observedAtMs, status,
// remainingPercent, windows). A probe error, malformed shape
// or identity mismatch clears the observation to unknown —
// never carried forward, never defaulted available.
import {
  normalizeQuotaSnapshot, quotaSnapshotBlocker,
  quotaValidUntilMs,
} from "./account-groups.mjs";

/**
 * Tracker bound to one exact reservation+account. Claim and
 * final gates re-check freshness (600s cap, 5s skew) on every
 * read; another account's snapshot is not evidence here.
 */
export function createQuotaTracker({ now = () => Date.now() } = {}) {
  let current = null;
  return Object.freeze({
    observe(rawSnapshot, { reservationId = null } = {}) {
      const snapshot = normalizeQuotaSnapshot(rawSnapshot);
      const blocker = quotaSnapshotBlocker(
        snapshot, now(), snapshot?.accountId ?? null);
      if (blocker !== null && blocker !== "quota_exhausted" &&
          blocker !== "auth_required") {
        current = null;
        return null;
      }
      current = {
        accountId: snapshot.accountId,
        reservationId,
        status: snapshot.status,
        percent: snapshot.remainingPercent ?? null,
        observedAtMs: snapshot.observedAtMs,
        validUntilMs: quotaValidUntilMs(snapshot),
        providerIdentityHash: snapshot.providerIdentityHash,
        windows: snapshot.windows ?? null,
      };
      return { ...current };
    },
    clear() { current = null; },
    observation() { return current ? { ...current } : null; },
    blockerFor({ accountId = null, reservationId = null } = {}) {
      if (!current) return "quota_unknown";
      if (accountId !== null && current.accountId !== accountId) {
        return "quota_unknown";
      }
      if (reservationId !== null &&
          current.reservationId !== reservationId) {
        return "quota_unknown";
      }
      return quotaSnapshotBlocker({
        accountId: current.accountId,
        providerIdentityHash: current.providerIdentityHash,
        observedAtMs: current.observedAtMs,
        status: current.status,
        remainingPercent: current.percent,
        windows: current.windows,
      }, now(), current.accountId);
    },
  });
}

/**
 * Probe one account and record the snapshot in its group
 * registry (identity pinning/quarantine live there). Any
 * probe failure is quota_unknown, never available.
 */
export async function refreshQuotaSnapshot({
  registry, group, account, probe,
}) {
  if (typeof probe !== "function") {
    return { ok: false, code: "quota_probe_unavailable",
      snapshot: null };
  }
  let snapshot;
  try {
    snapshot = await probe(account);
  } catch {
    return { ok: false, code: "quota_unknown", snapshot: null };
  }
  if (!snapshot || snapshot.accountId !== account.accountId) {
    return { ok: false, code: "quota_unknown", snapshot: null };
  }
  const recorded = registry.recordQuotaSnapshot(
    group.groupId, snapshot);
  return { ok: recorded.ok, code: recorded.code, snapshot };
}

/**
 * Probe every enabled account in one group (selection input),
 * serially and inside that group only.
 */
export async function refreshGroupQuota({ registry, group, probe }) {
  const snapshots = new Map();
  for (const account of group.accounts) {
    if (!account.enabled) continue;
    const { snapshot } = await refreshQuotaSnapshot(
      { registry, group, account, probe });
    if (snapshot) snapshots.set(account.accountId, snapshot);
  }
  return snapshots;
}
