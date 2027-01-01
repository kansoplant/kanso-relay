// Lease ownership (plan v0.5 §5; PR #133 findings 1/5/6,
// slice A) over the real Pool API (ADR-0021): acquire (Pool
// chooses strict tkN/launcher pair; daemon binding never sent
// or echoed) -> activate -> renew (sent identity must match)
// -> LOCAL quiesce (no Pool endpoint) -> release after
// quiescence + verified exit. Receipt first: an invalid/
// mismatched/exhausted grant is settled by releasing that
// exact lease or retained unhealthy with a durable rejected
// receipt (no token), never discarded, never launched. Lost
// acquire response: bounded same-requestId replay, then
// background reconciliation; a materialized lease is
// released, not launched. Token memory-only; epoch is a
// daemon-local fencing generation (Pool issues none).
import { randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";
import {
  DEFINITIVE_ACQUIRE_CODES, RECONCILE_DELAYS_MS, grantProblem,
  quotaClaimBlocker, settleReceipt,
} from "./lease-acquire.mjs";

const LOCAL_EPOCH = 1;

// Client contract (pool-lease-client.mjs; tests simulate):
// acquire({agentId,accountId,launchId,profileId,homeIdentity,
// requestId})->{ok,leaseId,token,profile,launcherProfile,
// expiresAtMs,renewAfterSeconds,...}; activate/renew/release
// take {leaseId,token,profile,...}. profileId is the expected
// profile or null (Pool chooses); a differing profile, a
// malformed pair or an exhausted/auth grant never launches.
export class LeaseOwnership {
  #client; #now; #setTimer; #clearTimer; #onFailure; #uuid;
  #timer = null; #token = null; #childKey = null;
  #quiescent = false; #quiesceReceipt = null;
  #binding = null; #activation = null;
  #profile = null; #launcherProfile = null;
  #renewInFlight = null; #releasing = false;
  #unresolved = null; // ambiguous acquire, no receipt yet
  #rejected = null; // rejected receipt, release unproven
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
  get unresolvedAcquire() {
    return this.#unresolved ? { ...this.#unresolved } : null;
  }
  // Rejected receipt (no token) for durable settlement.
  get rejectedLease() {
    return this.#rejected ? { ...this.#rejected } : null;
  }
  /** Refuse a held lease pre-spawn (e.g. no home mapping). */
  markRejected(reason) {
    if (!this.lease) return;
    this.#markRejected({ leaseId: this.lease.leaseId,
      profile: this.#profile,
      launcherProfile: this.#launcherProfile,
      expiresAtMs: this.lease.expiresAtMs }, reason);
    this.healthy = false; this.failureCode = reason;
  }
  #markRejected(grant, reason, requestId = null) {
    if (!isNonEmptyString(grant?.leaseId)) return;
    this.#rejected = { leaseId: grant.leaseId,
      profile: typeof grant.profile === "string"
        ? grant.profile : null,
      launcherProfile: grant.launcherProfile ?? null,
      reason, requestId, sinceMs: this.#now(),
      expiresAtMs: Number.isFinite(grant.expiresAtMs)
        ? grant.expiresAtMs : null };
  }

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

  // Background reconciliation of an ambiguous acquire.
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
          if (!resolved) {
            this.#markRejected(grant, reason, requestId);
            if (!this.lease) this.#retain(grant, binding);
          }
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
      requireProfilePair: true, nowMs: this.#now() });
    if (problem) {
      // Settle this exact lease or retain it unhealthy; the
      // mismatched/invalid profile is never launched.
      const settled = await settleReceipt(
        this.#client, grant, "launch_failed", this.#uuid);
      if (!settled) this.#markRejected(grant, problem, requestId);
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

  // Activate: Pool receives only a bounded terminalRef.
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
    if (res?.ok !== true ||
        (res.leaseId != null &&
          res.leaseId !== this.lease.leaseId) ||
        (res.profile != null && res.profile !== this.#profile) ||
        res.profileStatus === "quota_exhausted" ||
        res.profileStatus === "auth_required") {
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

  markQuiescent() { this.#quiescent = true; }

  // Local quiesce: claims stop; in-flight renewal settles.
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

  // Claim gate: fresh bound quota observation required.
  claimBlocker(quota = {}) {
    if (!this.lease || !this.healthy) return "lease_unhealthy";
    if (!this.#activation) return "lease_not_activated";
    if (this.#quiescent || this.#releasing) return "lease_quiescent";
    if (this.#now() >= this.lease.expiresAtMs) {
      return "lease_expired"; }
    return quotaClaimBlocker({ ...quota,
      expectedLeaseId: quota.quotaLeaseId != null ||
        quota.quotaProfile != null ? this.lease.leaseId : null,
      expectedProfile: quota.quotaLeaseId != null ||
        quota.quotaProfile != null ? this.#profile : null,
    }, this.#now());
  }

  // Release after quiescence + verified exit only.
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
    this.#rejected = null;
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
      rejectedLease: this.rejectedLease,
    };
  }
}
