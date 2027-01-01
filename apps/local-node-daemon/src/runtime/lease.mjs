// Lease ownership through session life (plan v0.5 §5). The
// supervisor owns the Pool lease end to end: acquire before
// spawn, renew throughout the session at renewAfterSeconds,
// release only after quiescence + verified child exit. The
// lease token stays in this object's memory: never in the
// registry, status snapshot or logs. Failed renewal stops
// claims immediately via onFailure; no claim is made on a
// lease known dead, and never two children on one lease.
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";

/**
 * Injected Pool lease client contract (provision team wires the
 * real Pool HTTP client; tests simulate):
 *   acquire({agentId, accountId, launchId})
 *     -> {leaseId, epoch, token, expiresAtMs, renewAfterSeconds}
 *   renew({leaseId, epoch, token})
 *     -> {leaseId, expiresAtMs, renewAfterSeconds}
 *   release({leaseId, epoch, token, outcome}) -> {ok:true}
 */
export class LeaseOwnership {
  #client; #now; #setTimer; #clearTimer; #onFailure;
  #timer = null;
  #token = null;
  #childKey = null;
  #quiescent = false;
  lease = null; // redacted view, no token
  healthy = false;
  failureCode = null;

  constructor({ client, now = () => Date.now(),
    setTimer = setTimeout, clearTimer = clearTimeout,
    onFailure = () => {} }) {
    if (!client?.acquire || !client?.renew || !client?.release) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "client_surface");
    }
    this.#client = client; this.#now = now;
    this.#setTimer = setTimer; this.#clearTimer = clearTimer;
    this.#onFailure = onFailure;
  }

  #validateGrant(grant, expectedLeaseId = null) {
    const ok = grant && isNonEmptyString(grant.leaseId) &&
      (expectedLeaseId === null || grant.leaseId === expectedLeaseId) &&
      Number.isFinite(grant.expiresAtMs) &&
      grant.expiresAtMs > this.#now() &&
      Number.isFinite(grant.renewAfterSeconds) &&
      grant.renewAfterSeconds > 0 &&
      this.#now() + grant.renewAfterSeconds * 1000 <
        grant.expiresAtMs;
    if (!ok) fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "grant_invalid");
    return grant;
  }

  async acquire({ agentId, accountId, launchId }) {
    if (this.lease) fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "held");
    let grant;
    try {
      grant = await this.#client.acquire({ agentId, accountId, launchId });
    } catch {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED);
    }
    this.#validateGrant(grant);
    if (!isNonEmptyString(grant.token)) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "token_missing");
    }
    this.#token = grant.token;
    this.lease = {
      leaseId: grant.leaseId, epoch: grant.epoch ?? null,
      expiresAtMs: grant.expiresAtMs,
      renewAfterSeconds: grant.renewAfterSeconds, renewals: 0,
    };
    this.healthy = true;
    this.#schedule();
    return this.snapshot();
  }

  #schedule() {
    this.#stopTimer();
    if (!this.healthy || !this.lease) return;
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
    this.healthy = false;
    this.failureCode = code;
    this.#stopTimer();
    this.#onFailure(code);
    return { ok: false, code };
  }

  /** One renewal; also the deterministic test entry point. */
  async renewOnce() {
    if (!this.lease || !this.healthy) {
      return { ok: false, code: RuntimeCode.LEASE_RENEW_FAILED };
    }
    let grant;
    try {
      grant = await this.#client.renew({
        leaseId: this.lease.leaseId, epoch: this.lease.epoch,
        token: this.#token,
      });
      this.#validateGrant(grant, this.lease.leaseId);
    } catch {
      return this.#failRenewal(RuntimeCode.LEASE_RENEW_FAILED);
    }
    this.lease.expiresAtMs = grant.expiresAtMs;
    this.lease.renewAfterSeconds = grant.renewAfterSeconds;
    this.lease.renewals += 1;
    this.#schedule();
    return { ok: true, expiresAtMs: grant.expiresAtMs,
      renewals: this.lease.renewals };
  }

  /** Exactly one child per exclusive lease, ever. */
  attachChild(childKey) {
    if (!this.lease || !isNonEmptyString(childKey)) {
      fail(RuntimeCode.LEASE_SECOND_CHILD);
    }
    if (this.#childKey !== null && this.#childKey !== childKey) {
      fail(RuntimeCode.LEASE_SECOND_CHILD);
    }
    this.#childKey = childKey;
  }

  markQuiescent() { this.#quiescent = true; }

  /**
   * Claim gate: healthy, unexpired lease and quota known and
   * positive. Quota zero/unknown observed before a claim stops
   * the claim (§5); it never burns an attempt.
   */
  claimBlocker({ quotaRemainingPercent = null } = {}) {
    if (!this.lease || !this.healthy) return "lease_unhealthy";
    if (this.#now() >= this.lease.expiresAtMs) return "lease_expired";
    if (!Number.isFinite(quotaRemainingPercent)) return "quota_unknown";
    if (quotaRemainingPercent <= 0) return "quota_exhausted";
    return null;
  }

  /**
   * Release only after quiescence and verified child exit.
   * Anything else is refused and the lease stays held, so a
   * successor can never overlap a possibly-live child.
   */
  async release({ childExited, outcome = "closed" } = {}) {
    if (!this.lease) return { ok: true, alreadyReleased: true };
    if (!this.#quiescent || childExited !== true) {
      fail(RuntimeCode.LEASE_RELEASE_UNSAFE);
    }
    this.#stopTimer();
    const { leaseId, epoch } = this.lease;
    await this.#client.release(
      { leaseId, epoch, token: this.#token, outcome });
    this.lease = null;
    this.#token = null;
    this.healthy = false;
    return { ok: true, leaseId };
  }

  /** Redacted status view: token is never exposed. */
  snapshot() {
    if (!this.lease) return null;
    return {
      leaseId: this.lease.leaseId, epoch: this.lease.epoch,
      expiresAtMs: this.lease.expiresAtMs,
      renewAfterSeconds: this.lease.renewAfterSeconds,
      renewals: this.lease.renewals,
      healthy: this.healthy, failureCode: this.failureCode,
      childAttached: this.#childKey !== null,
    };
  }
}
