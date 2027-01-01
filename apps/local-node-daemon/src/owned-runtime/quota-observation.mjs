// Quota observation wiring (PR #133 finding 6, slice A;
// source facts round 3): real Pool quota is profile status
// plus provider-probe facts, not a percent. After acquire/
// activate/renew this wrapper refreshes Pool and inspects
// the leased profile; only an inspection naming this exact
// leaseId+profile in reserved/active phase with fresh
// source facts (stale === false, present lastProbeAtMs,
// both required rate-limit windows present and not
// exhausted) can become an available observation, bound to
// that lease/profile and stamped with the probe time —
// never fetch/refresh time, never a grant percent. Stale/
// unknown/exhausted/auth never become available: a failed/
// mismatched observation clears the previous positive
// value, a grant whose pair/identity mismatches the request
// is returned unsettled-observed (LeaseOwnership settles it)
// with the tracker cleared, and release/fail clears the
// bound observation. No percent-only fallback: a lease
// client without profile inspection admits nothing. An
// inspection carrying no source fields at all is the
// injected simulated seam; the real wire client always
// sends them, and then they are enforced here and again
// in the tracker/final gate.
import { createQuotaTracker } from "./pool-authority.mjs";
import {
  grantProblem, profilePairProblem,
} from "../runtime/lease-acquire.mjs";

export function createQuotaObservation({
  baseLeaseClient, now = () => Date.now(),
}) {
  const tracker = createQuotaTracker({ now });
  let lastRenewAfterSeconds = null;

  async function observeQuota(method, grant, args) {
    if (Number.isFinite(grant?.renewAfterSeconds) &&
        grant.renewAfterSeconds > 0) {
      lastRenewAfterSeconds = grant.renewAfterSeconds;
    }
    const renewAfterSeconds = grant?.renewAfterSeconds ??
      lastRenewAfterSeconds;
    // Expected identity: acquire proves its own pair (and the
    // requested profile when set); renew/activate must name
    // the lease/profile they were addressed to when Pool sent
    // identity fields. Anything else clears and observes
    // nothing — the grant still returns for settlement.
    let leaseId; let profile;
    if (method === "acquire") {
      if (grantProblem(grant, {
        expectedProfile: args?.profileId ?? null,
        requireToken: true, requireProfilePair: true,
        nowMs: now(),
      }) !== null) {
        tracker.clear(); return;
      }
      leaseId = grant.leaseId; profile = grant.profile;
    } else {
      leaseId = args?.leaseId ?? null;
      profile = args?.profile ?? null;
      if (!leaseId || profilePairProblem(profile,
            Number(profile?.slice(2))) !== null ||
          (grant?.leaseId != null && grant.leaseId !== leaseId) ||
          (grant?.profile != null && grant.profile !== profile) ||
          grant?.profileStatus === "quota_exhausted" ||
          grant?.profileStatus === "auth_required" ||
          (method === "renew" && grantProblem(grant, {
            expectedLeaseId: leaseId, expectedProfile: profile,
            nowMs: now() }) !== null)) {
        tracker.clear(); return;
      }
    }
    if (typeof baseLeaseClient.profile !== "function" ||
        typeof baseLeaseClient.refresh !== "function") {
      tracker.clear(); return;
    }
    try {
      await baseLeaseClient.refresh();
      const inspected = await baseLeaseClient.profile(
        profile, { leaseId });
      const exact = inspected?.profile === profile &&
        inspected?.leaseId === leaseId &&
        (inspected?.leasePhase === "reserved" ||
          inspected?.leasePhase === "active");
      // The real wire client always reports source facts;
      // their presence switches this observation to the
      // fail-closed source-checked path.
      const sourceChecked = inspected != null &&
        ("stale" in inspected || "lastProbeAtMs" in inspected ||
          "rateLimits" in inspected ||
          "observationValid" in inspected);
      let status = inspected?.status === "available" && !exact
        ? "unknown" : inspected?.status ?? "unknown";
      if (sourceChecked && status === "available" &&
          inspected.quotaObservationValid !== true) {
        status = "unknown";
      }
      tracker.observe({
        leaseId, profile,
        profileStatus: status,
        ...(sourceChecked ? {
          // Percent derives from the windows and the stamp
          // is the probe time; neither grant fields nor
          // fetch time can freshen a stale source.
          sourceChecked: true,
          stale: inspected.stale ?? null,
          lastProbeAtMs: inspected.lastProbeAtMs ?? null,
          rateLimits: inspected.rateLimits ?? null,
          quotaRemainingPercent:
            inspected.quotaRemainingPercent ?? null,
        } : {
          // Simulated seam only: percent additional, with
          // the seam's timestamp when sent.
          quotaRemainingPercent:
            inspected?.quotaRemainingPercent ??
            grant?.quotaRemainingPercent ?? null,
          quotaObservedAtMs: inspected?.quotaObservedAtMs ??
            grant?.quotaObservedAtMs ?? now(),
        }),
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
      if ((err?.code === "quota_exhausted" ||
            err?.code === "auth_required") &&
          args?.leaseId && args?.profile) {
        tracker.observe({ leaseId: args.leaseId,
          profile: args.profile, profileStatus: err.code,
          renewAfterSeconds: lastRenewAfterSeconds });
      } else {
        tracker.clear();
      }
      throw err;
    }
    await observeQuota(method, grant, args);
    return grant;
  };

  const settling = (method) => async (args) => {
    try {
      return await baseLeaseClient[method](args);
    } finally {
      const obs = tracker.observation();
      if (obs && obs.leaseId === args?.leaseId) tracker.clear();
    }
  };

  const leaseClient = {
    acquire: observing("acquire"),
    renew: observing("renew"),
    activate: observing("activate"),
    quiesce: (args) => baseLeaseClient.quiesce(args),
    release: settling("release"),
    ...(typeof baseLeaseClient.fail === "function"
      ? { fail: settling("fail") } : {}),
    // Recovery inspection passthrough: never observes quota.
    ...(typeof baseLeaseClient.profile === "function"
      ? { profile: (profile, opts) =>
            baseLeaseClient.profile(profile, opts) } : {}),
    ...(typeof baseLeaseClient.refresh === "function"
      ? { refresh: () => baseLeaseClient.refresh() } : {}),
  };
  return Object.freeze({ tracker, leaseClient });
}
