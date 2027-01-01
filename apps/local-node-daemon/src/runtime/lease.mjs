// Lease ownership through session life (plan v0.5 §5, R6;
// PR #133 findings 1/5/6) over the real Pool API (ADR-0021):
// acquire (Pool chooses profile/launcher; daemon binding is
// never sent to or echoed by Pool) -> activate (bounded
// terminalRef) -> renew (same leaseId/profile corroborated)
// -> LOCAL quiesce (Pool has no quiesce endpoint: claims stop
// here, renewal settles) -> release after quiescence +
// verified child exit. Receipt first (finding 5): a grant is
// retained (leaseId/token) before validation; an invalid or
// profile-mismatched grant is settled by releasing that exact
// lease or retained unhealthy for unresolved settlement,
// never discarded, never launched. A lost acquire response is
// ambiguous ownership: bounded same-requestId replay (Pool
// idempotency), then background reconciliation on that
// requestId; a materialized lease is released, not launched.
// Token memory-only. Epoch is a daemon-local fencing
// generation (Pool issues none); fencing identity downstream
// is the pair (leaseId, epoch), leaseId Pool-unique per lease.
import { randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";
import {
  DEFINITIVE_ACQUIRE_CODES, RECONCILE_DELAYS_MS, grantProblem,
  quotaClaimBlocker, settleReceipt,
} from "./lease-acquire.mjs";

const LOCAL_EPOCH = 1;

/**
 * Client contract (pool-lease-client.mjs is the real wire
 * client; tests simulate it). Pool facts only, no binding or
 * epoch echo required/trusted:
 *   acquire({agentId, accountId, launchId, profileId,
 *     homeIdentity, requestId}) -> {ok, leaseId, token,
 *     profile, launcherProfile, expiresAtMs,
 *     renewAfterSeconds, quotaRemainingPercent, ...}
 *   activate({leaseId, token, profile, launchId,
 *     registrationId, sessionGeneration,
 *     registrationGeneration}) -> {ok, leaseId}
 *   renew({leaseId, token, profile}) -> {ok, leaseId,
 *     profile?, expiresAtMs, renewAfterSeconds, quota...}
 *   release({leaseId, token, outcome, requestId})
 *     -> {ok, leaseId}
 * profileId is the expected profile or null (Pool chooses);
 * a differing returned profile is never launched.
 */
export class LeaseOwnership {
  #client; #now; #setTimer; #clearTimer; #onFailure; #uuid;
  #timer = null; #token = null; #childKey = null;
  #quiescent = false; #quiesceReceipt = null;
  #binding = null; #activation = null;
  #profile = null; #launcherProfile = null;
  #renewInFlight = null; #releasing = false;
  #unresolved = null; // ambiguous acquire, no receipt yet
  lease = null; // redacted view, no token
  healthy = false; failureCode = null;

  constructor({ client, now = () => Date.now(),
    setTimer = setTimeout, clearTimer = clearTimeout,
    onFailure = () => {}, uuid = randomUUID }) {
    if (!client?.acquire || !client?.activate || !client?.renew ||
        !client?.release) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "client_surface");
    }
    this.#client = client; this.#now = now;
    this.#setTimer = setTimer; this.#clearTimer = clearTimer;
    this.#onFailure = onFailure; this.#uuid = uuid;
  }

  get activated() { return this.#activation !== null; }
  get quiescent() { return this.#quiescent; }
  get profile() { return this.#profile; }
  /** Ambiguous-acquire state for settlement persistence. */
  get unresolvedAcquire() {
    return this.#unresolved ? { ...this.#unresolved } : null;
  }

  /** Retain a receipt unhealthy for supervisor settlement. */
  #retain(grant, binding) {
    this.#token = isNonEmptyString(grant.token) ? grant.token : null;
    this.#binding = binding;
    this.#profile = grant.profile ?? null;
    this.#launcherProfile = grant.launcherProfile ?? null;
    const renewAfterSeconds =
      Number.isFinite(grant.renewAfterSeconds) &&
      grant.renewAfterSeconds > 0 ? grant.renewAfterSeconds : 60;
    this.lease = {
      leaseId: grant.leaseId, epoch: LOCAL_EPOCH,
      expiresAtMs: Number.isFinite(grant.expiresAtMs)
        ? grant.expiresAtMs : this.#now(),
      renewAfterSeconds, renewals: 0,
    };
    this.healthy = false;
    this.failureCode = RuntimeCode.LEASE_ACQUIRE_FAILED;
    // Renewal keeps it settleable; never claimable.
    if (this.#token && this.lease.expiresAtMs > this.#now()) {
      this.#schedule();
    }
  }

  // Bounded background reconciliation of an ambiguous acquire
  // on its requestId: a materialized lease is released, or
  // retained for settlement when release is unproven.
  // Exhaustion leaves #unresolved set (Pool TTL backstop).
  #reconcileInBackground(binding, requestId, reason) {
    this.#unresolved = { requestId, leaseId: null, reason,
      attempts: 0, sinceMs: this.#now() };
    const step = async () => {
      const state = this.#unresolved;
      if (!state) return;
      state.attempts += 1;
      let resolved = false;
      try {
        const grant = await this.#client.acquire(
          { ...binding, requestId });
        if (isNonEmptyString(grant?.leaseId)) {
          state.leaseId = grant.leaseId;
          resolved = await settleReceipt(this.#client, grant,
            "launch_failed", this.#uuid);
          if (!resolved && !this.lease) this.#retain(grant, binding);
          // Receipt now owned by settlement either way.
          resolved = true;
        }
      } catch (err) {
        resolved = DEFINITIVE_ACQUIRE_CODES.has(err?.code);
      }
      if (resolved) { this.#unresolved = null; return; }
      const delay = RECONCILE_DELAYS_MS[state.attempts - 1];
      if (delay !== undefined) {
        const t = this.#setTimer(() => void step(), delay);
        t?.unref?.(); }
    };
    const timer = this.#setTimer(
      () => void step(), RECONCILE_DELAYS_MS[0]);
    timer?.unref?.();
  }

  async acquire({ agentId, accountId, launchId,
    profileId = null, homeIdentity = null }) {
    if (this.lease || this.#unresolved) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "held"); }
    const binding = { agentId, accountId, launchId,
      profileId, homeIdentity };
    const requestId = this.#uuid();
    let grant = null; let lastCode = null;
    // Initial attempt + bounded same-requestId replays: a
    // lost response replays to the original lease instead of
    // minting a second one or discarding the first.
    for (let attempt = 0; attempt < 3 && !grant; attempt += 1) {
      try {
        grant = await this.#client.acquire({ ...binding, requestId });
      } catch (err) {
        lastCode = err?.code ?? null;
        if (DEFINITIVE_ACQUIRE_CODES.has(lastCode)) {
          fail(RuntimeCode.LEASE_ACQUIRE_FAILED, lastCode);
        }
      }
      // Incomplete receipt may still be a real lease: replay
      // for a complete one before declaring ambiguity.
      if (grant && attempt < 2 &&
          (!isNonEmptyString(grant.leaseId) ||
           !isNonEmptyString(grant.token))) {
        grant = null;
      }
    }
    if (!grant) {
      this.#reconcileInBackground(binding, requestId,
        lastCode ?? "receipt_incomplete");
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "ambiguous_ownership");
    }
    const problem = grantProblem(grant, {
      expectedProfile: profileId ?? null, requireToken: true,
      nowMs: this.#now() });
    if (problem) {
      // Settle this exact lease or retain it unhealthy; the
      // mismatched/invalid profile is never launched.
      const settled = await settleReceipt(
        this.#client, grant, "launch_failed", this.#uuid);
      if (!settled && isNonEmptyString(grant.leaseId)) {
        this.#retain(grant, binding);
      } else if (!settled) {
        this.#reconcileInBackground(binding, requestId, problem);
      }
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, problem);
    }
    this.#token = grant.token; this.#binding = binding;
    this.#profile = grant.profile;
    this.#launcherProfile = grant.launcherProfile ?? null;
    this.lease = {
      leaseId: grant.leaseId, epoch: LOCAL_EPOCH,
      expiresAtMs: grant.expiresAtMs,
      renewAfterSeconds: grant.renewAfterSeconds, renewals: 0,
    };
    this.healthy = true;
    this.#schedule();
    return this.snapshot();
  }

  // Activate: registration/generations are local facts; Pool
  // receives only the client's bounded terminalRef.
  async activate({ registrationId, sessionGeneration,
    registrationGeneration }) {
    if (!this.lease || this.#activation || !this.healthy) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "state");
    }
    let res;
    try {
      res = await this.#client.activate({
        leaseId: this.lease.leaseId, token: this.#token,
        profile: this.#profile, launchId: this.#binding.launchId,
        registrationId, sessionGeneration, registrationGeneration });
    } catch {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED);
    }
    if (res?.ok !== true || res.leaseId !== this.lease.leaseId) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "receipt");
    }
    this.#activation = { registrationId, sessionGeneration,
      registrationGeneration };
    return this.snapshot();
  }

  #schedule() {
    this.#stopTimer();
    if (!this.lease || this.#releasing) return;
    const delay = this.lease.renewAfterSeconds * 1000;
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      void this.renewOnce();
    }, delay);
    this.#timer?.unref?.();
  }

  #stopTimer() {
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }

  #failRenewal(code) {
    const first = this.healthy;
    this.healthy = false;
    this.failureCode = code;
    // Claims stop now; renewal retries while ownership is
    // unresolved, only a corroborated renewal restores health.
    this.#schedule();
    if (first) this.#onFailure(code);
    return { ok: false, code };
  }

  /** One renewal; also the deterministic test entry point. */
  renewOnce() {
    if (!this.lease) {
      return Promise.resolve(
        { ok: false, code: RuntimeCode.LEASE_RENEW_FAILED });
    }
    if (this.#releasing) {
      // Release owns the wire; renewal resumes if it is refused.
      return Promise.resolve({ ok: false, deferred: true,
        code: RuntimeCode.LEASE_RELEASE_REFUSED });
    }
    if (this.#renewInFlight) return this.#renewInFlight;
    this.#renewInFlight = (async () => {
      let grant;
      try {
        grant = await this.#client.renew({
          leaseId: this.lease.leaseId, token: this.#token,
          profile: this.#profile });
        const problem = grantProblem(grant, {
          expectedLeaseId: this.lease.leaseId,
          expectedProfile: this.#profile, nowMs: this.#now() });
        if (problem) fail(RuntimeCode.LEASE_RENEW_FAILED, problem);
      } catch {
        return this.#failRenewal(RuntimeCode.LEASE_RENEW_FAILED);
      } finally {
        this.#renewInFlight = null;
      }
      this.lease.expiresAtMs = grant.expiresAtMs;
      this.lease.renewAfterSeconds = grant.renewAfterSeconds;
      this.lease.renewals += 1;
      if (this.#activation) {
        this.healthy = true;
        this.failureCode = null;
      }
      this.#schedule();
      return { ok: true, expiresAtMs: grant.expiresAtMs,
        renewals: this.lease.renewals };
    })();
    return this.#renewInFlight;
  }

  /** Exactly one child per exclusive lease, ever. */
  attachChild(childKey) {
    if (!this.lease || !this.healthy || !isNonEmptyString(childKey)) {
      fail(RuntimeCode.LEASE_SECOND_CHILD);
    }
    if (this.#childKey !== null && this.#childKey !== childKey) {
      fail(RuntimeCode.LEASE_SECOND_CHILD);
    }
    this.#childKey = childKey;
  }

  /** Local-only legacy marker; supervisor uses quiesce(). */
  markQuiescent() { this.#quiescent = true; }

  // Local quiesce (no Pool endpoint): claims stop at once and
  // in-flight renewal settles before release can race it.
  async quiesce({ outcome = "closed" } = {}) {
    void outcome;
    if (!this.lease) return { ok: true, alreadyReleased: true };
    if (this.#quiescent && this.#quiesceReceipt) {
      return { ok: true, receipt: this.#quiesceReceipt, local: true };
    }
    this.#quiescent = true;
    while (this.#renewInFlight) {
      try { await this.#renewInFlight; } catch { /* settled */ }
    }
    this.#quiesceReceipt = `local-quiesce:${this.lease.leaseId}`;
    return { ok: true, receipt: this.#quiesceReceipt, local: true };
  }

  // Claim gate: activated, healthy, unexpired, and a fresh
  // quota observation (status primary, percent additional;
  // quotaClaimBlocker in lease-acquire.mjs).
  claimBlocker(quota = {}) {
    if (!this.lease || !this.healthy) return "lease_unhealthy";
    if (!this.#activation) return "lease_not_activated";
    if (this.#quiescent || this.#releasing) return "lease_quiescent";
    if (this.#now() >= this.lease.expiresAtMs) return "lease_expired";
    return quotaClaimBlocker(quota, this.#now());
  }

  // Release only after local quiescence + verified exit, on
  // an exact receipt; refusal retains ownership + renewal.
  async release({ childExited, outcome = "closed" } = {}) {
    if (!this.lease) return { ok: true, alreadyReleased: true };
    if (!this.#quiescent || childExited !== true) {
      fail(RuntimeCode.LEASE_RELEASE_UNSAFE);
    }
    if (this.#renewInFlight) await this.#renewInFlight;
    this.#releasing = true;
    this.#stopTimer();
    const { leaseId } = this.lease;
    let res = null;
    try {
      res = await this.#client.release(
        { leaseId, token: this.#token, outcome,
          profile: this.#profile, requestId: this.#uuid() });
    } catch { res = null; }
    this.#releasing = false;
    if (res?.ok !== true || res.leaseId !== leaseId) {
      this.#schedule(); // renewal resumes during settlement
      return { ok: false, retained: true,
        code: RuntimeCode.LEASE_RELEASE_REFUSED };
    }
    this.#stopTimer();
    this.lease = null;
    this.#token = null;
    this.#binding = null;
    this.#activation = null;
    this.#profile = null;
    this.#launcherProfile = null;
    this.healthy = false;
    return { ok: true, leaseId };
  }

  /** Redacted status view: token is never exposed. */
  snapshot() {
    if (!this.lease) return null;
    return {
      leaseId: this.lease.leaseId, epoch: this.lease.epoch,
      epochSource: "local",
      profile: this.#profile,
      launcherProfile: this.#launcherProfile,
      expiresAtMs: this.lease.expiresAtMs,
      renewAfterSeconds: this.lease.renewAfterSeconds,
      renewals: this.lease.renewals,
      healthy: this.healthy, failureCode: this.failureCode,
      activated: this.activated, quiescent: this.#quiescent,
      childAttached: this.#childKey !== null,
      unresolvedAcquire: this.unresolvedAcquire,
    };
  }
}
