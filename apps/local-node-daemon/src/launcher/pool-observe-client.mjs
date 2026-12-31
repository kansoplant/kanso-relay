// External Pool authority observe-only wire client (launcher
// plan v3 points 3-4). The Pool — never this daemon — owns lease
// acquire/renew/release; this client only OBSERVES the lease the
// external owner already holds for the exact registration/home,
// over one wire call:
//
//   GET {endpoint}/pool/observe?registrationId=<uuid>
//     -> { schemaVersion:1, observedAtMs, registrationId,
//          recipientId, registrationGeneration, homeIdentity,
//          homeRef, lease:{ poolLeaseRef, fencingEpoch,
//          expiresAtMs, ownership, leaseScope, state },
//          quota:{ remainingPercent, observedAtMs, stale } }
//
// There is deliberately no acquire/renew/release/transfer method
// on this class, and the only HTTP request it can issue is that
// GET. If the Pool service does not implement the observe surface
// yet, every call fails closed (pool_unavailable /
// pool_response_invalid) — never an in-memory substitute.
//
// Composition surface: async check(request) refreshes the
// observation over the wire and answers the journal
// PoolLeaseChecker port; the synchronous fencing ports
// (checkLease/readiness/snapshot) evaluate the cached observation
// and refuse once it is older than maxObservationAgeMs, so a
// stale observation can never fence a submit.
import { resolveCredentialRef } from "./credential-ref.mjs";

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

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
   * One observe GET. Validates schema and the exact expected
   * binding; a lease for another registration/home/generation is
   * pool_lease_mismatch, a stale quota snapshot is
   * pool_quota_stale. Caches only a fully valid observation.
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
        observation.homeIdentity !== e.homeIdentity) {
      throw poolError("pool_lease_mismatch");
    }
    if (observation.quota.stale) throw poolError("pool_quota_stale");
    this.#observation = observation;
    return this.summary();
  }

  /** Metadata-only summary of the cached observation, or null. */
  summary() {
    const o = this.#observation;
    if (!o) return null;
    return Object.freeze({
      observedAtMs: o.observedAtMs,
      leaseState: o.lease.state,
      fencingEpoch: o.lease.fencingEpoch,
      leaseExpiresAtMs: o.lease.expiresAtMs,
      ownership: o.lease.ownership,
      leaseScope: o.lease.leaseScope,
      quotaRemainingPercent: o.quota.remainingPercent,
      quotaStale: o.quota.stale,
      stale: this.#now() - o.observedAtMs > this.#maxObservationAgeMs,
    });
  }

  #freshObservation() {
    const o = this.#observation;
    if (!o || this.#now() - o.observedAtMs > this.#maxObservationAgeMs) {
      return null;
    }
    return o;
  }

  /**
   * Journal PoolLeaseChecker port: refresh over the wire, then
   * answer ok only when the observed lease matches the request
   * (including the expected lease ref/epoch on recheck).
   */
  async check(request) {
    const unknown = (reasonCode) => ({
      kind: "unknown",
      registrationId: request.registrationId,
      homeRef: request.homeRef,
      reasonCode,
    });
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
        o.recipientId !== request.recipientId) {
      return unknown("pool_lease_mismatch");
    }
    if (request.expectedPoolLeaseRef !== null &&
        (o.lease.poolLeaseRef !== request.expectedPoolLeaseRef ||
         o.lease.fencingEpoch !== request.expectedFencingEpoch)) {
      return unknown("pool_lease_fencing");
    }
    if (o.lease.state !== "active" || this.#now() >= o.lease.expiresAtMs) {
      return unknown("pool_lease_expired");
    }
    return {
      kind: "ok",
      registrationId: o.registrationId,
      registrationGeneration: o.registrationGeneration,
      sessionGeneration: request.sessionGeneration,
      recipientId: o.recipientId,
      homeRef: o.homeRef,
      ownership: o.lease.ownership,
      leaseScope: o.lease.leaseScope,
      poolLeaseRef: o.lease.poolLeaseRef,
      fencingEpoch: o.lease.fencingEpoch,
      expiresAtMs: o.lease.expiresAtMs,
    };
  }

  /** Adapter fencing port over the cached observation (sync). */
  checkLease({ leaseId, epoch, homeIdentity, registrationId } = {}, phase = "pre_intent") {
    const o = this.#freshObservation();
    if (!o) return defer("pool_observation_stale");
    if (leaseId !== o.lease.poolLeaseRef || epoch !== o.lease.fencingEpoch ||
        homeIdentity !== o.homeIdentity ||
        registrationId !== o.registrationId) {
      return refuse("pool_lease_fencing");
    }
    if (o.lease.state === "held") return refuse("pool_lease_held");
    if (o.lease.state !== "active" || this.#now() >= o.lease.expiresAtMs) {
      return defer("pool_lease_expired");
    }
    if (phase !== "final_gate" && o.quota.remainingPercent <= 0) {
      return defer("pool_quota_exhausted");
    }
    return { ok: true, validUntilMs: o.lease.expiresAtMs };
  }

  /** Readiness over the cached observation (sync, observe-only). */
  readiness({ registrationId, homeIdentity } = {}) {
    const o = this.#freshObservation();
    if (!o) return defer("pool_observation_stale");
    if (registrationId !== o.registrationId ||
        homeIdentity !== o.homeIdentity) {
      return refuse("pool_lease_mismatch");
    }
    if (o.lease.state !== "active" || this.#now() >= o.lease.expiresAtMs) {
      return defer("pool_lease_expired");
    }
    if (o.quota.remainingPercent <= 0) return defer("pool_quota_exhausted");
    return { ok: true, homeIdentity: o.homeIdentity };
  }

  snapshot() {
    const o = this.#observation;
    if (!o) return Object.freeze([]);
    return Object.freeze([Object.freeze({
      homeIdentity: o.homeIdentity,
      registrationId: o.registrationId,
      epoch: o.lease.fencingEpoch,
      quotaRemainingPercent: o.quota.remainingPercent,
      quotaObservedAt: o.quota.observedAtMs,
      quotaFresh: !o.quota.stale &&
        this.#now() - o.observedAtMs <= this.#maxObservationAgeMs,
      leased: o.lease.state === "active" && this.#now() < o.lease.expiresAtMs,
      held: o.lease.state === "held",
    })]);
  }
}
