// Quota observation wiring (PR #133 finding 6, integration
// round 2): real Pool quota is profile status, not a
// percent. After every acquire/activate/renew this wrapper
// refreshes Pool and inspects the leased profile
// (POST /api/v1/refresh + GET /api/v1/profiles/:profile, the
// orca-wake contract); that status, stamped at observation
// time on the renew cadence, is the primary claim/final-gate
// condition and a percent Pool sent is additional only. A
// failed observation clears the previous positive value to
// unknown; a renew reporting quota_exhausted/auth_required
// records that status before the failure propagates. A lease
// client without profile inspection (injected simulated
// seam) falls back to the percent it carries; the real Pool
// client always inspects, so a percent alone never admits.
import { createQuotaTracker } from "./pool-authority.mjs";

export function createQuotaObservation({
  baseLeaseClient, now = () => Date.now(),
}) {
  const tracker = createQuotaTracker({ now });
  let lastProfile = null;
  let lastLeaseId = null;
  let lastRenewAfterSeconds = null;

  async function observeQuota(grant, args) {
    const profile = grant?.profile ?? args?.profile ?? lastProfile;
    const leaseId = grant?.leaseId ?? args?.leaseId ?? lastLeaseId;
    if (profile) lastProfile = profile;
    if (leaseId) lastLeaseId = leaseId;
    if (Number.isFinite(grant?.renewAfterSeconds) &&
        grant.renewAfterSeconds > 0) {
      lastRenewAfterSeconds = grant.renewAfterSeconds;
    }
    const renewAfterSeconds = grant?.renewAfterSeconds ??
      lastRenewAfterSeconds;
    if (typeof baseLeaseClient.profile !== "function" ||
        typeof baseLeaseClient.refresh !== "function" ||
        !profile) {
      tracker.observe({ ...grant, renewAfterSeconds });
      return;
    }
    try {
      await baseLeaseClient.refresh();
      const inspected = await baseLeaseClient.profile(
        profile, { leaseId });
      tracker.observe({
        profileStatus: inspected?.status ?? "unknown",
        // Percent additional only: the inspected record's
        // percent wins, else the lease response's.
        quotaRemainingPercent:
          inspected?.quotaRemainingPercent ??
          grant?.quotaRemainingPercent ?? null,
        quotaObservedAtMs: now(),
        renewAfterSeconds,
      });
    } catch {
      tracker.clear();
    }
  }

  const observing = (method) => async (args) => {
    let grant;
    try {
      grant = await baseLeaseClient[method](args);
    } catch (err) {
      if (err?.code === "quota_exhausted" ||
          err?.code === "auth_required") {
        tracker.observe({ profileStatus: err.code,
          renewAfterSeconds: lastRenewAfterSeconds });
      } else {
        tracker.clear();
      }
      throw err;
    }
    await observeQuota(grant, args);
    return grant;
  };

  const leaseClient = {
    acquire: observing("acquire"),
    renew: observing("renew"),
    activate: observing("activate"),
    quiesce: (args) => baseLeaseClient.quiesce(args),
    release: (args) => baseLeaseClient.release(args),
    ...(typeof baseLeaseClient.fail === "function"
      ? { fail: (args) => baseLeaseClient.fail(args) } : {}),
  };
  return Object.freeze({ tracker, leaseClient });
}
