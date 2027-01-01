// Composition Pool authority over the supervisor-owned lease
// (plan v0.5 §5; PR #133 finding 6): the supervisor acquires/
// renews/releases the Pool lease; the delivery sidecar
// observes it through this adapter (check / checkLease /
// readiness / snapshot) over the same lease state. It never
// acquires a second lease and never substitutes the in-memory
// reference Pool: without a healthy supervisor lease every
// surface refuses, and unknown/stale/zero quota holds at every
// phase including the final gate (checkLease final_gate).
//
// Quota observation (finding 6, integration round 2;
// source facts round 3): the real Pool contract is profile
// status plus provider-probe facts, not a percent. Lease
// responses carry no quota percent; wiring refreshes Pool
// (POST /api/v1/refresh) and inspects the leased profile
// (GET /api/v1/profiles/:profile) after acquire/activate/
// renew. The observed status (available / quota_exhausted /
// auth_required; a leased profile reported in_use counts
// available only for this exact lease) is the primary
// condition, and a wire observation (sourceChecked) also
// carries stale/lastProbeAtMs/rateLimits: it admits only
// when stale === false, the probe time is present, not
// future-dated beyond bounded skew and inside the bounded
// validity window on the renew cadence, and both required
// windows (primary 300m, secondary 10080m) are present and
// not exhausted. Fetch/refresh time never substitutes for
// probe time. The percent is derived from the windows'
// remaining share (min across windows), never synthesized
// from status; a present invalid or zero percent blocks.
// Unknown/stale/exhausted/auth refuse at claim time and at
// the final gate; a failed observation clears the previous
// positive value to unknown immediately, never carried
// forward indefinitely. Observations without sourceChecked
// are the injected simulated seam only (stamped status/
// percent); production wiring always source-checks.
import {
  profileQuotaProblem,
} from "./pool-profile-facts.mjs";

/** Bounded clock skew tolerated on quota timestamps. */
export const QUOTA_MAX_FUTURE_SKEW_MS = 5_000;
const QUOTA_DEFAULT_MAX_AGE_MS = 90_000;
const QUOTA_RENEW_GRACE_MS = 30_000;
const QUOTA_MAX_VALIDITY_MS = 600_000;

const validPercent = (v) =>
  Number.isFinite(v) && v >= 0 && v <= 100;
const PROFILE_STATUSES = new Set(
  ["available", "quota_exhausted", "auth_required"]);
const normalizeStatus = (v) =>
  PROFILE_STATUSES.has(v) ? v : "unknown";
const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;

/**
 * Quota/status observation tracker fed by wiring. observe()
 * takes the merged observation facts {profileStatus|status,
 * quotaRemainingPercent|percent, quotaObservedAtMs,
 * renewAfterSeconds}: status is primary, percent (when Pool
 * sent one) additional. A percent-only observation (injected
 * simulated seam, no profile inspection available) still
 * requires a valid percent. observe(null)/clear() on a
 * failed observation. value() is the fresh percent or null;
 * observation() is the full stamped record (or null).
 */
export function createQuotaTracker({ now = () => Date.now() } = {}) {
  let current = null; // {status, percent, observedAtMs, validUntilMs}
  return Object.freeze({
    observe(grant) {
      if (!grant || typeof grant !== "object") {
        current = null; return null;
      }
      // Observation is bound to one exact lease/profile; an
      // unbound or malformed binding clears, never admits.
      const leaseId = grant.leaseId ?? null;
      const profile = grant.profile ?? null;
      if ((leaseId !== null &&
            (typeof leaseId !== "string" || leaseId === "")) ||
          (profile !== null && !PROFILE_PATTERN.test(profile))) {
        current = null; return null;
      }
      const rawStatus = grant.profileStatus ?? grant.status ?? null;
      const status = rawStatus === null
        ? null : normalizeStatus(rawStatus);
      const rawPercent = grant.quotaRemainingPercent ??
        grant.percent ?? null;
      const percentAbsent = rawPercent === null;
      // Present-but-invalid percent is never ignored where it
      // would matter; exhausted/auth status stands on its own.
      if (!percentAbsent && !validPercent(rawPercent) &&
          (status === null || status === "available")) {
        current = null; return null;
      }
      if (status === null && percentAbsent) {
        current = null; return null;
      }
      // A source-checked (wire) observation is stamped with
      // the provider probe time only; a missing probe time
      // clears instead of falling back to fetch time.
      const sourceChecked = grant.sourceChecked === true;
      if (sourceChecked &&
          !Number.isFinite(grant.lastProbeAtMs)) {
        current = null; return null;
      }
      const observedAtMs = sourceChecked
        ? grant.lastProbeAtMs
        : Number.isFinite(grant.quotaObservedAtMs)
          ? grant.quotaObservedAtMs
          : Number.isFinite(grant.observedAtMs)
            ? grant.observedAtMs : now();
      if (observedAtMs - now() > QUOTA_MAX_FUTURE_SKEW_MS) {
        current = null; return null;
      }
      // Validity covers the renew cadence the observation
      // arrived on, plus bounded grace; never open-ended.
      const renewMs = Number.isFinite(grant.renewAfterSeconds) &&
        grant.renewAfterSeconds > 0
        ? grant.renewAfterSeconds * 1000 + QUOTA_RENEW_GRACE_MS
        : QUOTA_DEFAULT_MAX_AGE_MS;
      const validForMs = Math.min(renewMs, QUOTA_MAX_VALIDITY_MS);
      current = { status, leaseId, profile,
        percent: percentAbsent || !validPercent(rawPercent)
          ? null : rawPercent,
        observedAtMs,
        validUntilMs: observedAtMs + validForMs,
        ...(sourceChecked ? { sourceChecked: true,
          stale: grant.stale ?? null,
          lastProbeAtMs: grant.lastProbeAtMs,
          rateLimits: grant.rateLimits ?? null } : {}) };
      return { ...current };
    },
    clear() { current = null; },
    observation() { return current ? { ...current } : null; },
    value() {
      if (!current) return null;
      return quotaBlockerFor(current, now()) === null
        ? current.percent : null;
    },
  });
}

/**
 * Normalize a quotaProvider result to a blocker code or null.
 * Providers may return a bare percent (a live reading asserted
 * current at call time, injected seam), an observation
 * {status, percent, observedAtMs, validUntilMs} (percent may
 * be null when status is available and Pool sent none), or
 * null/undefined (unknown). Freshness is enforced here so
 * the final gate never trusts a stale positive value.
 */
export function quotaBlockerFor(quota, nowMs, expected = null) {
  // A bare percent carries no observation time or lease
  // binding: unknown, never synthesized fresh at gate time.
  if (quota === null || quota === undefined ||
      typeof quota === "number") return "quota_unknown";
  const obs = quota;
  if (expected !== null &&
      (obs.leaseId !== expected.leaseId ||
       obs.profile !== expected.profile)) {
    return "quota_unknown";
  }
  if (!obs || typeof obs !== "object") return "quota_unknown";
  const rawStatus = obs.status ?? obs.profileStatus ?? null;
  const status = rawStatus === null
    ? null : normalizeStatus(rawStatus);
  const percent = obs.percent ?? obs.quotaRemainingPercent ?? null;
  const percentAbsent = percent === null;
  if (status === null && !validPercent(percent)) {
    return "quota_unknown";
  }
  if (status === "available" && !percentAbsent &&
      !validPercent(percent)) {
    return "quota_unknown";
  }
  if (!Number.isFinite(obs.observedAtMs) ||
      obs.observedAtMs - nowMs > QUOTA_MAX_FUTURE_SKEW_MS) {
    return "quota_unknown";
  }
  if (!Number.isFinite(obs.validUntilMs) ||
      obs.validUntilMs <= obs.observedAtMs ||
      obs.validUntilMs - obs.observedAtMs >
        QUOTA_MAX_VALIDITY_MS) {
    return "quota_unknown";
  }
  if (nowMs >= obs.validUntilMs) return "quota_stale";
  // Wire observations re-prove their source facts at every
  // gate: stale/missing probe or windows and exhausted
  // windows refuse here exactly as at claim time, and the
  // stamp must be the probe time, never fetch time.
  if (obs.sourceChecked === true) {
    if (obs.observedAtMs !== obs.lastProbeAtMs) {
      return "quota_unknown";
    }
    const sourceProblem = profileQuotaProblem(obs, nowMs);
    if (sourceProblem !== null) return sourceProblem;
  }
  if (status === "quota_exhausted") return "quota_exhausted";
  if (status === "auth_required") return "auth_required";
  if (status !== null && status !== "available") {
    return "quota_unknown";
  }
  if (!percentAbsent && percent <= 0) return "quota_exhausted";
  return null;
}

function quotaValidUntilMs(quota, nowMs) {
  return Number.isFinite(quota?.validUntilMs)
    ? quota.validUntilMs : nowMs;
}

export class OwnedPoolAuthority {
  #getSupervisor; #getBinding; #quotaProvider; #now;

  /**
   * getBinding() -> {registrationId, registrationGeneration,
   *   sessionGeneration, recipientId, homeRef, homeIdentity,
   *   active} or null before registration/finalization.
   * quotaProvider() -> percent | observation | null.
   */
  constructor({ getSupervisor, getBinding,
    quotaProvider = () => null, now = () => Date.now() }) {
    this.#getSupervisor = getSupervisor;
    this.#getBinding = getBinding;
    this.#quotaProvider = quotaProvider;
    this.#now = now;
  }

  #lease() {
    return this.#getSupervisor()?.status()?.lease ?? null;
  }

  #expectedQuotaBinding() {
    const lease = this.#lease();
    return lease
      ? { leaseId: lease.leaseId, profile: lease.profile ?? null }
      : null;
  }

  #quotaBlocker() {
    const code = quotaBlockerFor(this.#quotaProvider(),
      this.#now(), this.#expectedQuotaBinding());
    return code
      ? { ok: false, outcome: "waiting", code }
      : null;
  }

  /** Authority validity is bounded by quota freshness too. */
  #validUntilMs() {
    return Math.min(this.#lease().expiresAtMs,
      quotaValidUntilMs(this.#quotaProvider(), this.#now()));
  }

  #leaseBlocker({ leaseId = null, epoch = null } = {}) {
    const binding = this.#getBinding();
    const lease = this.#lease();
    if (!binding?.active || !lease) {
      return { ok: false, outcome: "refused", code: "pool_lease_unknown" };
    }
    if (!lease.healthy) {
      return { ok: false, outcome: "refused", code: "lease_unhealthy" };
    }
    if (this.#now() >= lease.expiresAtMs) {
      return { ok: false, outcome: "waiting", code: "pool_lease_expired" };
    }
    if (leaseId !== null && leaseId !== lease.leaseId) {
      return { ok: false, outcome: "refused", code: "pool_lease_fencing" };
    }
    if (epoch !== null && epoch !== undefined && epoch !== lease.epoch) {
      return { ok: false, outcome: "refused", code: "pool_lease_fencing" };
    }
    return null;
  }

  /** Journal PoolLeaseChecker port (pre_intent / recheck). */
  async check(request) {
    const binding = this.#getBinding();
    const denied = (code) => ({
      kind: "denied",
      registrationId: request.registrationId,
      registrationGeneration: request.registrationGeneration,
      sessionGeneration: request.sessionGeneration,
      recipientId: request.recipientId,
      homeRef: request.homeRef,
      reasonCode: code,
    });
    if (!binding?.active ||
        request.registrationId !== binding.registrationId ||
        request.registrationGeneration !==
          binding.registrationGeneration ||
        request.sessionGeneration !== binding.sessionGeneration ||
        request.recipientId !== binding.recipientId ||
        request.homeRef !== binding.homeRef) {
      return denied("pool_binding_mismatch");
    }
    const blocker = this.#leaseBlocker({
      leaseId: request.expectedPoolLeaseRef ?? null,
      epoch: request.expectedFencingEpoch ?? null,
    }) ?? this.#quotaBlocker();
    if (blocker) return denied(blocker.code);
    const lease = this.#lease();
    return {
      kind: "ok",
      registrationId: binding.registrationId,
      registrationGeneration: binding.registrationGeneration,
      sessionGeneration: binding.sessionGeneration,
      recipientId: binding.recipientId,
      homeRef: binding.homeRef,
      ownership: request.expectedOwnership,
      leaseScope: request.expectedLeaseScope,
      poolLeaseRef: lease.leaseId,
      fencingEpoch: lease.epoch,
      expiresAtMs: this.#validUntilMs(),
    };
  }

  /**
   * Adapter fencing port; runs at pre_intent and final_gate.
   * Unknown/stale/zero quota refuses at the final gate
   * exactly as at claim time, and validUntilMs never extends
   * past quota freshness.
   */
  checkLease({ leaseId, epoch, homeIdentity, registrationId } = {}) {
    const binding = this.#getBinding();
    if (!binding?.active ||
        registrationId !== binding.registrationId ||
        homeIdentity !== binding.homeIdentity) {
      return { ok: false, outcome: "refused", code: "pool_lease_fencing" };
    }
    const blocker = this.#leaseBlocker({ leaseId, epoch }) ??
      this.#quotaBlocker();
    if (blocker) return blocker;
    return { ok: true, validUntilMs: this.#validUntilMs() };
  }

  readiness({ registrationId, homeIdentity } = {}) {
    const binding = this.#getBinding();
    if (!binding?.active ||
        registrationId !== binding.registrationId ||
        homeIdentity !== binding.homeIdentity) {
      return { ok: false, outcome: "refused",
        code: "successor_not_qualified" };
    }
    const blocker = this.#leaseBlocker() ?? this.#quotaBlocker();
    if (blocker) return blocker;
    return { ok: true, homeIdentity };
  }

  snapshot() {
    const binding = this.#getBinding();
    const lease = this.#lease();
    if (!binding || !lease) return Object.freeze([]);
    const quota = this.#quotaProvider();
    const quotaCode = quotaBlockerFor(quota, this.#now(),
      this.#expectedQuotaBinding());
    return Object.freeze([Object.freeze({
      homeIdentity: binding.homeIdentity,
      registrationId: binding.registrationId,
      epoch: lease.epoch,
      profile: lease.profile ?? null,
      profileStatus: typeof quota === "object" && quota !== null
        ? quota.status ?? quota.profileStatus ?? null : null,
      quotaRemainingPercent:
        validPercent(quota?.percent) ? quota.percent : null,
      quotaObservedAtMs:
        Number.isFinite(quota?.observedAtMs)
          ? quota.observedAtMs : null,
      quotaFresh: quotaCode === null,
      leased: lease.healthy && this.#now() < lease.expiresAtMs &&
        quotaCode === null,
      held: !lease.healthy,
    })]);
  }
}
