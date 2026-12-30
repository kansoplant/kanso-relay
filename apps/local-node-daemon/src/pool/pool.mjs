// Daemon-local Pool / quota logic (activation packet §4C, R1/R3).
//
// The Pool — never the agent inside a session — decides account
// eligibility, home selection and rotation. A running attempt keeps
// its exact home/thread/lease until checkpoint or settlement;
// rotation applies to new attempts only. Quota-low, quota-stale and
// home-busy defer a new attempt without burning it; they are
// checked before claim/intent (R3: claim itself burns attempt_count
// server-side, so readiness must precede it).
//
// Pure logic with an injected clock: no I/O, no credential, no
// token. Homes are named by opaque identity + bare name only. This
// module is daemon-local decision logic; it adds no quota or
// work-assignment behaviour to the Relay server.
//
// Successor rule (R1): a home is bound to one exact registration;
// a successor (e.g. tk9 after tk7) inherits no token, registration
// or lease. Until Gate 0 requalifies it and its home is registered
// here explicitly, acquire refuses `successor_not_qualified`.
import { Code } from "../codex-b/contract.mjs";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

const defer = (code) => ({
  ok: false, outcome: "waiting", code, retryable: true, attemptBurned: false,
});
const refuse = (code) => ({
  ok: false, outcome: "refused", code, retryable: false, attemptBurned: false,
});

export class Pool {
  /**
   * In-memory reference logic only: never an external Pool
   * authority. Production composition rejects any pool carrying
   * this marker instead of substituting it for the real authority.
   */
  referenceOnly = true;
  #now;
  #leaseTtlMs;
  #maxQuotaAgeMs;
  #minQuotaPercent;
  #maxRenewals;
  #idFactory;
  #homes = new Map(); // homeIdentity -> home record
  #leases = new Map(); // leaseId -> lease record
  #attempts = new Map(); // attemptId -> attempt record
  #nextLease = 0;

  constructor({
    now = () => Date.now(),
    leaseTtlMs = 120_000,
    maxQuotaAgeMs = 300_000,
    minQuotaPercent = 10,
    maxRenewals = 30,
    idFactory = null,
  } = {}) {
    this.#now = now;
    this.#leaseTtlMs = leaseTtlMs;
    this.#maxQuotaAgeMs = maxQuotaAgeMs;
    this.#minQuotaPercent = minQuotaPercent;
    this.#maxRenewals = maxRenewals;
    // Production must inject unguessable ids; the counter is the
    // deterministic reference/test default, not a secret.
    this.#idFactory = idFactory ?? (() => `pool-lease-${++this.#nextLease}`);
  }

  // Register one exact home for one exact registration. Rebinding
  // or any predecessor-inheritance claim is refused (R1).
  registerHome(input = {}) {
    const h = input ?? {};
    if (
      h.inheritedFrom !== undefined ||
      h.tokenInherited === true ||
      h.registrationInherited === true
    ) {
      return refuse(Code.SUCCESSOR_NOT_QUALIFIED);
    }
    for (const field of [
      "homeIdentity", "homeBareName", "registrationId",
      "recipientId", "threadId",
    ]) {
      if (!isNonEmptyString(h[field])) return refuse(Code.INVALID_REGISTRATION);
    }
    if (!Number.isInteger(h.generation) || h.generation < 1) {
      return refuse(Code.INVALID_REGISTRATION);
    }
    const known = this.#homes.get(h.homeIdentity);
    if (known) {
      const same =
        known.registrationId === h.registrationId &&
        known.recipientId === h.recipientId &&
        known.generation === h.generation &&
        known.threadId === h.threadId &&
        known.homeBareName === h.homeBareName;
      return same
        ? { ok: true, homeIdentity: h.homeIdentity, alreadyRegistered: true }
        : refuse(Code.REGISTRATION_MISMATCH);
    }
    this.#homes.set(h.homeIdentity, {
      homeIdentity: h.homeIdentity,
      homeBareName: h.homeBareName,
      registrationId: h.registrationId,
      recipientId: h.recipientId,
      generation: h.generation,
      threadId: h.threadId,
      quota: null, // unknown until a fresh snapshot is recorded
      epoch: 0, // fencing token, bumped on every acquire
      leaseId: null,
    });
    if (h.quota) this.updateQuota(h.homeIdentity, h.quota);
    return { ok: true, homeIdentity: h.homeIdentity };
  }

  /** Record a quota snapshot. Stale/unknown quota never admits. */
  updateQuota(homeIdentity, quota = {}) {
    const home = this.#homes.get(homeIdentity);
    if (!home) return refuse(Code.HOME_MISMATCH);
    const { remainingPercent, observedAt, resetsAt = null } = quota ?? {};
    if (
      !Number.isFinite(remainingPercent) ||
      remainingPercent < 0 || remainingPercent > 100 ||
      !Number.isFinite(observedAt)
    ) {
      return refuse(Code.QUOTA_STALE);
    }
    home.quota = { remainingPercent, observedAt, resetsAt };
    return { ok: true };
  }

  #quotaState(home, at) {
    if (!home.quota) return { fresh: false, code: Code.QUOTA_STALE };
    if (at - home.quota.observedAt > this.#maxQuotaAgeMs) {
      return { fresh: false, code: Code.QUOTA_STALE };
    }
    if (home.quota.remainingPercent <= 0) {
      return { fresh: true, code: Code.QUOTA_EXHAUSTED };
    }
    if (home.quota.remainingPercent < this.#minQuotaPercent) {
      return { fresh: true, code: Code.QUOTA_LOW };
    }
    return { fresh: true, code: null };
  }

  #leaseLive(lease, at) {
    return lease && lease.state === "active" && at < lease.expiresAt;
  }

  /** Readiness for one exact home before claim/intent (R3). */
  readiness({ registrationId, homeIdentity } = {}) {
    const home = this.#homes.get(homeIdentity);
    if (!home || home.registrationId !== registrationId) {
      return refuse(Code.SUCCESSOR_NOT_QUALIFIED);
    }
    const at = this.#now();
    const quota = this.#quotaState(home, at);
    if (quota.code) return defer(quota.code);
    const lease = this.#leases.get(home.leaseId);
    if (this.#leaseLive(lease, at) || lease?.state === "held") {
      return defer(Code.POOL_HOME_BUSY);
    }
    return { ok: true, homeIdentity, quota: { ...home.quota } };
  }

  // Acquire a lease for a NEW attempt: eligible homes bound to the
  // exact registration, highest fresh quota, then freshest snapshot,
  // then home identity. An attempt holding a home keeps it; a held
  // quota-exhausted attempt never re-acquires here (resubmitDecision).
  acquire({ attemptId, registrationId, recipientId, generation, homeIdentity } = {}) {
    if (!isNonEmptyString(attemptId)) return refuse(Code.INVALID_REGISTRATION);
    const attempt = this.#attempts.get(attemptId);
    if (attempt?.state === "held_quota_exhausted") {
      return refuse(Code.RESUBMIT_FORBIDDEN);
    }
    if (attempt?.state === "in_flight") {
      const lease = this.#leases.get(attempt.leaseId);
      if (this.#leaseLive(lease, this.#now())) {
        return { ok: true, lease: this.#leaseView(lease), alreadyHeld: true };
      }
      return defer(Code.LEASE_EXPIRED);
    }
    const bound = [...this.#homes.values()].filter(
      (h) =>
        h.registrationId === registrationId &&
        h.recipientId === recipientId &&
        h.generation === generation &&
        (homeIdentity === undefined || h.homeIdentity === homeIdentity),
    );
    if (bound.length === 0) return refuse(Code.SUCCESSOR_NOT_QUALIFIED);
    const at = this.#now();
    const eligible = [];
    const deferCodes = [];
    for (const home of bound) {
      const quota = this.#quotaState(home, at);
      const lease = this.#leases.get(home.leaseId);
      if (quota.code) deferCodes.push(quota.code);
      else if (this.#leaseLive(lease, at) || lease?.state === "held") {
        deferCodes.push(Code.POOL_HOME_BUSY);
      } else eligible.push(home);
    }
    if (eligible.length === 0) {
      // Most actionable deferral first; all are waiting, none burns.
      const priority = [
        Code.QUOTA_LOW, Code.QUOTA_EXHAUSTED,
        Code.QUOTA_STALE, Code.POOL_HOME_BUSY,
      ];
      return defer(priority.find((c) => deferCodes.includes(c)) ?? Code.POOL_EXHAUSTED);
    }
    eligible.sort((a, b) =>
      b.quota.remainingPercent - a.quota.remainingPercent ||
      b.quota.observedAt - a.quota.observedAt ||
      (a.homeIdentity < b.homeIdentity ? -1 : 1));
    const home = eligible[0];
    home.epoch += 1; // fencing: every prior holder is now stale
    const lease = {
      leaseId: this.#idFactory(),
      homeIdentity: home.homeIdentity,
      registrationId,
      recipientId,
      attemptId,
      epoch: home.epoch,
      acquiredAt: at,
      expiresAt: at + this.#leaseTtlMs,
      renewals: 0,
      state: "active",
      checkpoint: null,
    };
    home.leaseId = lease.leaseId;
    this.#leases.set(lease.leaseId, lease);
    this.#attempts.set(attemptId, {
      attemptId, homeIdentity: home.homeIdentity,
      leaseId: lease.leaseId, state: "in_flight", checkpoint: null,
    });
    return { ok: true, lease: this.#leaseView(lease) };
  }

  #leaseView(lease) {
    return Object.freeze({
      leaseId: lease.leaseId,
      homeIdentity: lease.homeIdentity,
      registrationId: lease.registrationId,
      recipientId: lease.recipientId,
      attemptId: lease.attemptId,
      epoch: lease.epoch,
      acquiredAt: lease.acquiredAt,
      expiresAt: lease.expiresAt,
      renewals: lease.renewals,
    });
  }

  #fencedLease({ leaseId, epoch, homeIdentity, registrationId }) {
    const lease = this.#leases.get(leaseId);
    if (!lease) return { error: refuse(Code.POOL_LEASE_UNKNOWN) };
    const home = this.#homes.get(lease.homeIdentity);
    if (
      epoch !== lease.epoch || epoch !== home.epoch ||
      (homeIdentity !== undefined && homeIdentity !== lease.homeIdentity) ||
      (registrationId !== undefined && registrationId !== lease.registrationId)
    ) {
      return { error: refuse(Code.POOL_LEASE_FENCING) };
    }
    return { lease, home };
  }

  /** Renew a live lease. Expired leases never renew (R3 bounds). */
  renew({ leaseId, epoch } = {}) {
    const { lease, error } = this.#fencedLease({ leaseId, epoch });
    if (error) return error;
    if (lease.state !== "active") return refuse(Code.POOL_LEASE_FENCING);
    const at = this.#now();
    if (at >= lease.expiresAt) return defer(Code.LEASE_EXPIRED);
    if (lease.renewals >= this.#maxRenewals) {
      return refuse(Code.LEASE_EXPIRED);
    }
    lease.renewals += 1;
    lease.expiresAt = at + this.#leaseTtlMs;
    return { ok: true, lease: this.#leaseView(lease) };
  }

  // Release a lease. A stale-epoch holder cannot release the
  // current holder's lease; a held lease releases only with
  // proven-not-injected or operator disposition (R6).
  release({ leaseId, epoch, provenNotInjected = false, operatorDisposition = null } = {}) {
    const { lease, home, error } = this.#fencedLease({ leaseId, epoch });
    if (error) return error;
    if (lease.state === "released") return { ok: true, alreadyReleased: true };
    if (lease.state === "held" && !provenNotInjected && !operatorDisposition) {
      return refuse(Code.RESUBMIT_FORBIDDEN);
    }
    lease.state = "released";
    if (home.leaseId === leaseId) home.leaseId = null;
    const attempt = this.#attempts.get(lease.attemptId);
    if (attempt?.leaseId === leaseId) this.#attempts.delete(lease.attemptId);
    return { ok: true };
  }

  // Fencing/expiry gate before intent and at the final gate.
  // Pre-intent also requires fresh sufficient quota; at the final
  // gate low-but-positive quota keeps the home, only fresh
  // known-exhausted quota defers, proven not submitted.
  checkLease({ leaseId, epoch, homeIdentity, registrationId } = {}, phase = "pre_intent") {
    const { lease, home, error } = this.#fencedLease({
      leaseId, epoch, homeIdentity, registrationId,
    });
    if (error) return error;
    if (lease.state === "held") return refuse(Code.RESUBMIT_FORBIDDEN);
    if (lease.state !== "active") return refuse(Code.POOL_LEASE_FENCING);
    const at = this.#now();
    if (at >= lease.expiresAt) return defer(Code.LEASE_EXPIRED);
    const quota = this.#quotaState(home, at);
    if (phase === "final_gate") {
      if (quota.fresh && quota.code === Code.QUOTA_EXHAUSTED) {
        return defer(Code.QUOTA_EXHAUSTED);
      }
    } else if (quota.code) {
      return defer(quota.code);
    }
    return { ok: true, validUntilMs: lease.expiresAt, lease: this.#leaseView(lease) };
  }

  /** Store an opaque checkpoint reference (id/digest, never content). */
  recordCheckpoint({ attemptId, leaseId, epoch, checkpoint } = {}) {
    const { lease, error } = this.#fencedLease({ leaseId, epoch });
    if (error) return error;
    if (lease.attemptId !== attemptId) return refuse(Code.POOL_LEASE_FENCING);
    lease.checkpoint = checkpoint ?? null;
    const attempt = this.#attempts.get(attemptId);
    if (attempt) attempt.checkpoint = checkpoint ?? null;
    return { ok: true };
  }

  // Quota exhausted mid-turn: hold the attempt on its home with
  // its checkpoint; no resend elsewhere until non-injection is
  // proven or an operator dispositions it.
  markQuotaExhaustedMidTurn({ attemptId, leaseId, epoch, checkpoint } = {}) {
    const { lease, home, error } = this.#fencedLease({ leaseId, epoch });
    if (error) return error;
    if (lease.attemptId !== attemptId) return refuse(Code.POOL_LEASE_FENCING);
    lease.state = "held";
    if (checkpoint !== undefined) lease.checkpoint = checkpoint;
    home.quota = {
      remainingPercent: 0, observedAt: this.#now(),
      resetsAt: home.quota?.resetsAt ?? null,
    };
    this.#attempts.set(attemptId, {
      attemptId, homeIdentity: lease.homeIdentity, leaseId,
      state: "held_quota_exhausted", checkpoint: lease.checkpoint,
    });
    return { ok: true, outcome: "held", code: Code.QUOTA_EXHAUSTED, attemptBurned: false };
  }

  /** May this attempt be submitted (again) on some home? */
  resubmitDecision({ attemptId, provenNotInjected = false, operatorDisposition = null } = {}) {
    const attempt = this.#attempts.get(attemptId);
    if (!attempt) return { ok: true, action: "acquire_new" };
    if (attempt.state === "in_flight") {
      return { ok: true, action: "keep_home", homeIdentity: attempt.homeIdentity };
    }
    if (!provenNotInjected && !operatorDisposition) {
      return refuse(Code.RESUBMIT_FORBIDDEN);
    }
    const lease = this.#leases.get(attempt.leaseId);
    if (lease) {
      this.release({
        leaseId: lease.leaseId, epoch: lease.epoch,
        provenNotInjected, operatorDisposition,
      });
    }
    return { ok: true, action: "acquire_new" };
  }

  /** Metadata-only health view: no paths, no credentials. */
  snapshot() {
    const at = this.#now();
    return Object.freeze([...this.#homes.values()].map((home) => {
      const lease = this.#leases.get(home.leaseId);
      return Object.freeze({
        homeIdentity: home.homeIdentity,
        registrationId: home.registrationId,
        epoch: home.epoch,
        quotaRemainingPercent: home.quota?.remainingPercent ?? null,
        quotaObservedAt: home.quota?.observedAt ?? null,
        quotaFresh: home.quota
          ? at - home.quota.observedAt <= this.#maxQuotaAgeMs
          : false,
        leased: this.#leaseLive(lease, at),
        held: lease?.state === "held",
      });
    }));
  }
}
