// External Pool authority observe-only wire client (launcher
// plan v3 points 3-4). The Pool — never this daemon — owns lease
// acquire/renew/release; this client only OBSERVES the lease the
// external owner already holds for the exact registration/home,
// over one wire call:
//
//   GET {endpoint}/pool/observe?registrationId=<uuid>
//     -> { schemaVersion:1, observedAtMs, registrationId,
//          recipientId, registrationGeneration, sessionGeneration,
//          homeIdentity, homeRef, lease:{ poolLeaseRef,
//          fencingEpoch, expiresAtMs, ownership, leaseScope,
//          state }, quota:{ remainingPercent, observedAtMs,
//          stale } }
//
// sessionGeneration is an authoritative Pool fact on the wire:
// the journal's C2 check binds BOTH generations, so a response
// without it (or with another session's) can never satisfy a
// check — it is never synthesized from the request. There is
// deliberately no acquire/renew/release/transfer method on this
// class, and the only HTTP request it can issue is that GET. If
// the Pool service does not implement the observe surface yet,
// every call fails closed (pool_unavailable /
// pool_response_invalid) — never an in-memory substitute.
//
// One readiness predicate (#notReadyCode) governs every surface:
// observe() itself, the journal check() port, and the sync
// fencing ports (checkLease/readiness/snapshot) all refuse the
// same stale/future/expired/held/zero-quota observations, so
// preflight and runtime can never disagree about readiness.
// Known-zero quota holds at EVERY phase, final_gate included;
// low-positive quota is the caller's policy, zero is exhaustion.
import { resolveCredentialRef } from "./credential-ref.mjs";

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
/** Bounded clock skew tolerated on Pool timestamps. */
export const POOL_MAX_FUTURE_SKEW_MS = 5000;

function poolError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

const refuse = (code) => ({
  ok: false, outcome: "refused", code, retryable: false, attemptBurned: false,
});
const defer = (code) => ({
  ok: false, outcome: "waiting", code, retryable: true, attemptBurned: false,
});

/** Strict wire-schema validation; nothing is defaulted into facts. */
export function validatePoolObservation(raw) {
  const bad = () => { throw poolError("pool_response_invalid"); };
  if (!isPlain(raw) || raw.schemaVersion !== 1) bad();
  for (const f of ["registrationId", "recipientId", "homeIdentity", "homeRef"]) {
    if (!isNonEmptyString(raw[f])) bad();
  }
  if (!Number.isInteger(raw.registrationGeneration) ||
      raw.registrationGeneration < 1) bad();
  if (!Number.isInteger(raw.sessionGeneration) ||
      raw.sessionGeneration < 1) bad();
  if (!Number.isFinite(raw.observedAtMs)) bad();
  const lease = raw.lease;
  if (!isPlain(lease) || !isNonEmptyString(lease.poolLeaseRef) ||
      !Number.isInteger(lease.fencingEpoch) || lease.fencingEpoch < 1 ||
      !Number.isFinite(lease.expiresAtMs) ||
      lease.ownership !== "external_owned" ||
      !["inject_only", "session_processing"].includes(lease.leaseScope) ||
      !["active", "held", "released", "expired"].includes(lease.state)) bad();
  const quota = raw.quota;
  if (!isPlain(quota) || !Number.isFinite(quota.remainingPercent) ||
      quota.remainingPercent < 0 || quota.remainingPercent > 100 ||
      !Number.isFinite(quota.observedAtMs) ||
      typeof quota.stale !== "boolean") bad();
  return Object.freeze({
    observedAtMs: raw.observedAtMs,
    registrationId: raw.registrationId,
    recipientId: raw.recipientId,
    registrationGeneration: raw.registrationGeneration,
    sessionGeneration: raw.sessionGeneration,
    homeIdentity: raw.homeIdentity,
    homeRef: raw.homeRef,
    lease: Object.freeze({ ...lease }),
    quota: Object.freeze({ ...quota }),
  });
}

export class PoolObserveClient {
  #endpoint; #credentialRef; #resolveCredential; #fetch; #timeoutMs;
  #maxObservationAgeMs; #expected; #now; #observation = null;

  constructor({
    endpoint, credentialRef, timeoutMs = 10000,
    maxObservationAgeMs = 30000, expected,
    fetchImpl = fetch, env = process.env, readDpapiFile,
    resolveCredential = null, now = () => Date.now(),
  } = {}) {
    this.#endpoint = String(endpoint).replace(/\/$/, "");
    this.#credentialRef = credentialRef;
    this.#timeoutMs = timeoutMs;
    this.#maxObservationAgeMs = maxObservationAgeMs;
    this.#expected = expected;
    this.#fetch = fetchImpl;
    this.#now = now;
    this.#resolveCredential = resolveCredential ??
      ((ref) => resolveCredentialRef(ref, { env, readDpapiFile }));
  }

  /**
   * The single readiness predicate over an observation, or null
   * when ready. Freshness covers BOTH timestamps (outer snapshot
   * and quota's own observedAtMs) with bounded future skew; an
   * "active" label with a past expiry or zero quota is not ready.
   */
  #notReadyCode(o) {
    const now = this.#now();
    for (const ts of [o.observedAtMs, o.quota.observedAtMs]) {
      if (ts - now > POOL_MAX_FUTURE_SKEW_MS) {
        return "pool_observation_future";
      }
    }
    if (now - o.observedAtMs > this.#maxObservationAgeMs) {
      return "pool_observation_stale";
    }
    if (o.quota.stale ||
        now - o.quota.observedAtMs > this.#maxObservationAgeMs) {
      return "pool_quota_stale";
    }
    if (o.lease.state === "held") return "pool_lease_held";
    if (o.lease.state !== "active" || now >= o.lease.expiresAtMs) {
      return "pool_lease_expired";
    }
    if (o.quota.remainingPercent <= 0) return "pool_quota_exhausted";
    return null;
  }

  /**
   * One observe GET. Validates schema and the exact expected
   * binding (registration/recipient/both generations/home); a
   * lease for another binding is pool_lease_mismatch and clears
   * any cached observation. A schema-valid observation for the
   * exact binding is cached as evidence even when not ready,
   * then refused with the readiness code — every consumer
   * re-evaluates the same predicate over the cache, so a cached
   * zero-quota/expired lease can never fence a submit.
   */
  async observe() {
    const token = this.#resolveCredential(this.#credentialRef);
    const query = new URLSearchParams({
      registrationId: this.#expected.registrationId,
    });
    let res;
    try {
      res = await this.#fetch(`${this.#endpoint}/pool/observe?${query}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch {
      throw poolError("pool_unavailable");
    }
    if (!res.ok) throw poolError("pool_unavailable");
    let raw;
    try { raw = await res.json(); } catch {
      throw poolError("pool_response_invalid");
    }
    const observation = validatePoolObservation(raw);
    const e = this.#expected;
    if (observation.registrationId !== e.registrationId ||
        observation.recipientId !== e.recipientId ||
        observation.registrationGeneration !== e.generation ||
        (e.sessionGeneration !== undefined &&
          observation.sessionGeneration !== e.sessionGeneration) ||
        observation.homeIdentity !== e.homeIdentity) {
      this.#observation = null;
      throw poolError("pool_lease_mismatch");
    }
    this.#observation = observation;
    const notReady = this.#notReadyCode(observation);
    if (notReady) throw poolError(notReady);
    return this.summary();
  }

  /** Metadata-only summary of the cached observation, or null. */
  summary() {
    const o = this.#observation;
    if (!o) return null;
    return Object.freeze({
      observedAtMs: o.observedAtMs,
      sessionGeneration: o.sessionGeneration,
      leaseState: o.lease.state,
      fencingEpoch: o.lease.fencingEpoch,
      leaseExpiresAtMs: o.lease.expiresAtMs,
      ownership: o.lease.ownership,
      leaseScope: o.lease.leaseScope,
      quotaRemainingPercent: o.quota.remainingPercent,
      quotaObservedAtMs: o.quota.observedAtMs,
      quotaStale: o.quota.stale,
      stale: this.#now() - o.observedAtMs > this.#maxObservationAgeMs,
      ready: this.#notReadyCode(o) === null,
    });
  }

  /**
   * Journal PoolLeaseChecker port: refresh over the wire, then
   * answer ok only when the observed lease matches the request
   * exactly — both generations from the wire, and the expected
   * lease ref/epoch pins on recheck (mandatory there; a recheck
   * without pins is unknown, never ok).
   */
  async check(request) {
    const unknown = (reasonCode) => ({
      kind: "unknown",
      registrationId: request.registrationId,
      homeRef: request.homeRef,
      reasonCode,
    });
    if (!["pre_intent", "recheck"].includes(request.purpose)) {
      return unknown("pool_lease_unknown");
    }
    const hasRef = isNonEmptyString(request.expectedPoolLeaseRef);
    const hasEpoch = Number.isInteger(request.expectedFencingEpoch) &&
      request.expectedFencingEpoch >= 1;
    if (request.purpose === "recheck" && !(hasRef && hasEpoch)) {
      return unknown("pool_lease_fencing");
    }
    if (hasRef !== hasEpoch) return unknown("pool_lease_fencing");
    try {
      await this.observe();
    } catch (err) {
      return unknown(err?.code ?? "pool_unavailable");
    }
    const o = this.#observation;
    if (o.homeRef !== request.homeRef ||
        o.lease.ownership !== request.expectedOwnership ||
        o.lease.leaseScope !== request.expectedLeaseScope ||
        o.registrationGeneration !== request.registrationGeneration ||
        o.sessionGeneration !== request.sessionGeneration ||
        o.recipientId !== request.recipientId ||
        o.registrationId !== request.registrationId) {
      return unknown("pool_lease_mismatch");
    }
    if (hasRef &&
        (o.lease.poolLeaseRef !== request.expectedPoolLeaseRef ||
         o.lease.fencingEpoch !== request.expectedFencingEpoch)) {
      return unknown("pool_lease_fencing");
    }
    return {
      kind: "ok",
      registrationId: o.registrationId,
      registrationGeneration: o.registrationGeneration,
      sessionGeneration: o.sessionGeneration,
      recipientId: o.recipientId,
      homeRef: o.homeRef,
      ownership: o.lease.ownership,
      leaseScope: o.lease.leaseScope,
      poolLeaseRef: o.lease.poolLeaseRef,
      fencingEpoch: o.lease.fencingEpoch,
      expiresAtMs: o.lease.expiresAtMs,
    };
  }

  /**
   * Adapter fencing port over the cached observation (sync).
   * `phase` is recorded by callers only: known-zero quota and
   * every other not-ready fact hold at final_gate exactly as at
   * pre_intent — the final gate is where exhaustion matters most.
   */
  checkLease({ leaseId, epoch, homeIdentity, registrationId } = {}) {
    const o = this.#observation;
    if (!o) return defer("pool_observation_stale");
    if (leaseId !== o.lease.poolLeaseRef || epoch !== o.lease.fencingEpoch ||
        homeIdentity !== o.homeIdentity ||
        registrationId !== o.registrationId) {
      return refuse("pool_lease_fencing");
    }
    const notReady = this.#notReadyCode(o);
    if (notReady) {
      return notReady === "pool_lease_held"
        ? refuse(notReady) : defer(notReady);
    }
    return { ok: true, validUntilMs: o.lease.expiresAtMs };
  }

  /** Readiness over the cached observation (sync, observe-only). */
  readiness({ registrationId, homeIdentity, sessionGeneration } = {}) {
    const o = this.#observation;
    if (!o) return defer("pool_observation_stale");
    if (registrationId !== o.registrationId ||
        homeIdentity !== o.homeIdentity ||
        (sessionGeneration !== undefined &&
          sessionGeneration !== o.sessionGeneration)) {
      return refuse("pool_lease_mismatch");
    }
    const notReady = this.#notReadyCode(o);
    if (notReady) return defer(notReady);
    return { ok: true, homeIdentity: o.homeIdentity };
  }

  snapshot() {
    const o = this.#observation;
    if (!o) return Object.freeze([]);
    const now = this.#now();
    return Object.freeze([Object.freeze({
      homeIdentity: o.homeIdentity,
      registrationId: o.registrationId,
      epoch: o.lease.fencingEpoch,
      quotaRemainingPercent: o.quota.remainingPercent,
      quotaObservedAt: o.quota.observedAtMs,
      quotaFresh: !o.quota.stale &&
        now - o.quota.observedAtMs <= this.#maxObservationAgeMs &&
        o.quota.observedAtMs - now <= POOL_MAX_FUTURE_SKEW_MS,
      leased: this.#notReadyCode(o) === null,
      held: o.lease.state === "held",
    })]);
  }
}
