// Lease ownership through session life (plan v0.5 §5, R6).
// Pool lifecycle: acquire (exact agent/account/profile/home/
// launch binding, fencing epoch required) -> activate against
// the exact registration + generations -> renew throughout
// (epoch/binding corroborated every renewal) -> quiesce with
// stop/handover receipt -> release only after quiescence +
// verified child exit. Negative or ambiguous responses retain
// the lease and keep renewal running; ownership is never
// cleared on an unproven release. The token stays in memory:
// never in the registry, status snapshot or logs.
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";

const BINDING_KEYS = ["agentId", "accountId", "launchId",
  "profileId", "homeIdentity"];
const ACTIVATION_KEYS = [...BINDING_KEYS, "registrationId",
  "sessionGeneration", "registrationGeneration"];
const validEpoch = (e) =>
  (Number.isInteger(e) && e >= 1) || isNonEmptyString(e);

/**
 * Injected Pool lease client contract (provision team wires the
 * real Pool client; tests simulate). Every response must echo
 * leaseId + epoch and the binding fields it was given; a
 * missing or mismatched echo is ambiguous and fails closed:
 *   acquire({agentId, accountId, launchId, profileId,
 *     homeIdentity}) -> {ok:true, leaseId, epoch, token,
 *     expiresAtMs, renewAfterSeconds, ...binding}
 *   activate({leaseId, epoch, token, ...binding, registrationId,
 *     sessionGeneration, registrationGeneration})
 *     -> {ok:true, leaseId, epoch, ...activationBinding}
 *   renew({leaseId, epoch, token, ...binding})
 *     -> {ok:true, leaseId, epoch, expiresAtMs,
 *         renewAfterSeconds, ...binding}
 *   quiesce({leaseId, epoch, token, outcome})
 *     -> {ok:true, leaseId, epoch, quiesced:true, receipt?}
 *   release({leaseId, epoch, token, outcome})
 *     -> {ok:true, leaseId, epoch}
 */
export class LeaseOwnership {
  #client; #now; #setTimer; #clearTimer; #onFailure;
  #timer = null;
  #token = null;
  #childKey = null;
  #quiescent = false;
  #quiesceReceipt = null;
  #binding = null;
  #activation = null;
  #renewInFlight = null;
  #releasing = false;
  lease = null; // redacted view, no token
  healthy = false;
  failureCode = null;

  constructor({ client, now = () => Date.now(),
    setTimer = setTimeout, clearTimer = clearTimeout,
    onFailure = () => {} }) {
    if (!client?.acquire || !client?.activate || !client?.renew ||
        !client?.quiesce || !client?.release) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "client_surface");
    }
    this.#client = client; this.#now = now;
    this.#setTimer = setTimer; this.#clearTimer = clearTimer;
    this.#onFailure = onFailure;
  }

  get activated() { return this.#activation !== null; }
  get quiescent() { return this.#quiescent; }

  #echoesMatch(response, expected, keys) {
    return keys.every((k) => expected[k] === undefined ||
      response?.[k] === expected[k]);
  }

  #validateGrant(grant, expectedLeaseId = null) {
    const ok = grant && grant.ok !== false &&
      isNonEmptyString(grant.leaseId) &&
      (expectedLeaseId === null ||
        grant.leaseId === expectedLeaseId) &&
      validEpoch(grant.epoch) &&
      (expectedLeaseId === null ||
        grant.epoch === this.lease.epoch) &&
      Number.isFinite(grant.expiresAtMs) &&
      grant.expiresAtMs > this.#now() &&
      Number.isFinite(grant.renewAfterSeconds) &&
      grant.renewAfterSeconds > 0 &&
      this.#now() + grant.renewAfterSeconds * 1000 <
        grant.expiresAtMs;
    if (!ok) fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "grant_invalid");
    return grant;
  }

  async acquire({ agentId, accountId, launchId,
    profileId = null, homeIdentity = null }) {
    if (this.lease) fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "held");
    const binding = { agentId, accountId, launchId,
      profileId, homeIdentity };
    let grant;
    try {
      grant = await this.#client.acquire({ ...binding });
    } catch {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED);
    }
    this.#validateGrant(grant);
    if (!this.#echoesMatch(grant, binding, BINDING_KEYS)) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "binding_mismatch");
    }
    if (!isNonEmptyString(grant.token)) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "token_missing");
    }
    this.#token = grant.token;
    this.#binding = binding;
    this.lease = {
      leaseId: grant.leaseId, epoch: grant.epoch,
      expiresAtMs: grant.expiresAtMs,
      renewAfterSeconds: grant.renewAfterSeconds, renewals: 0,
    };
    this.healthy = true;
    this.#schedule();
    return this.snapshot();
  }

  /**
   * Activate against the exact registration/generations. The
   * session is not claimable before this corroboration lands.
   */
  async activate({ registrationId, sessionGeneration,
    registrationGeneration }) {
    if (!this.lease || this.#activation) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "state");
    }
    const expected = { ...this.#binding, registrationId,
      sessionGeneration, registrationGeneration };
    let res;
    try {
      res = await this.#client.activate({
        leaseId: this.lease.leaseId, epoch: this.lease.epoch,
        token: this.#token, ...expected });
    } catch {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED);
    }
    if (res?.ok !== true ||
        res.leaseId !== this.lease.leaseId ||
        res.epoch !== this.lease.epoch ||
        !this.#echoesMatch(res, expected, ACTIVATION_KEYS)) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "receipt");
    }
    this.#activation = expected;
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
    // Claims stop now (onFailure), but renewal keeps retrying
    // while ownership is unresolved: a transient failure must
    // not strand settlement, and a later corroborated renewal
    // is the only thing that restores health.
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
          leaseId: this.lease.leaseId, epoch: this.lease.epoch,
          token: this.#token, ...this.#binding,
          ...(this.#activation ?? {}) });
        this.#validateGrant(grant, this.lease.leaseId);
        if (!this.#echoesMatch(grant, this.#binding,
            BINDING_KEYS) ||
            (this.#activation && !this.#echoesMatch(
              grant, this.#activation, ACTIVATION_KEYS))) {
          fail(RuntimeCode.LEASE_RENEW_FAILED, "binding_mismatch");
        }
      } catch {
        return this.#failRenewal(RuntimeCode.LEASE_RENEW_FAILED);
      } finally {
        this.#renewInFlight = null;
      }
      this.lease.expiresAtMs = grant.expiresAtMs;
      this.lease.renewAfterSeconds = grant.renewAfterSeconds;
      this.lease.renewals += 1;
      this.healthy = true;
      this.failureCode = null;
      this.#schedule();
      return { ok: true, expiresAtMs: grant.expiresAtMs,
        renewals: this.lease.renewals };
    })();
    return this.#renewInFlight;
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

  /** Local-only legacy marker; supervisor uses quiesce(). */
  markQuiescent() { this.#quiescent = true; }

  /**
   * Pool quiesce (R6 stop/handover): requires an exact receipt.
   * Renewal keeps running through quiescence and settlement.
   */
  async quiesce({ outcome = "closed" } = {}) {
    if (!this.lease) return { ok: true, alreadyReleased: true };
    if (this.#quiescent && this.#quiesceReceipt) {
      return { ok: true, receipt: this.#quiesceReceipt };
    }
    let res;
    try {
      res = await this.#client.quiesce({
        leaseId: this.lease.leaseId, epoch: this.lease.epoch,
        token: this.#token, outcome, ...this.#binding });
    } catch {
      fail(RuntimeCode.LEASE_QUIESCE_FAILED);
    }
    if (res?.ok !== true || res.quiesced !== true ||
        res.leaseId !== this.lease.leaseId ||
        res.epoch !== this.lease.epoch) {
      fail(RuntimeCode.LEASE_QUIESCE_FAILED, "receipt");
    }
    this.#quiescent = true;
    this.#quiesceReceipt = isNonEmptyString(res.receipt)
      ? res.receipt : "quiesced";
    return { ok: true, receipt: this.#quiesceReceipt };
  }

  /**
   * Claim gate: activated, healthy, unexpired lease and quota
   * known and positive. Quota zero/unknown before a claim stops
   * the claim (§5); it never burns an attempt.
   */
  claimBlocker({ quotaRemainingPercent = null } = {}) {
    if (!this.lease || !this.healthy) return "lease_unhealthy";
    if (!this.#activation) return "lease_not_activated";
    if (this.#quiescent || this.#releasing) return "lease_quiescent";
    if (this.#now() >= this.lease.expiresAtMs) return "lease_expired";
    if (!Number.isFinite(quotaRemainingPercent)) return "quota_unknown";
    if (quotaRemainingPercent <= 0) return "quota_exhausted";
    return null;
  }

  /**
   * Release only after quiescence and verified child exit, and
   * only on an exact positive receipt. A refused, ambiguous or
   * failed release retains token/ownership and resumes renewal
   * so settlement can be retried; it never clears ownership.
   */
  async release({ childExited, outcome = "closed" } = {}) {
    if (!this.lease) return { ok: true, alreadyReleased: true };
    if (!this.#quiescent || childExited !== true) {
      fail(RuntimeCode.LEASE_RELEASE_UNSAFE);
    }
    if (this.#renewInFlight) await this.#renewInFlight;
    this.#releasing = true;
    this.#stopTimer();
    const { leaseId, epoch } = this.lease;
    let res = null;
    try {
      res = await this.#client.release(
        { leaseId, epoch, token: this.#token, outcome,
          ...this.#binding });
    } catch { res = null; }
    this.#releasing = false;
    if (res?.ok !== true || res.leaseId !== leaseId ||
        res.epoch !== epoch) {
      this.#schedule(); // renewal resumes during settlement
      return { ok: false, retained: true,
        code: RuntimeCode.LEASE_RELEASE_REFUSED };
    }
    this.lease = null;
    this.#token = null;
    this.#binding = null;
    this.#activation = null;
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
      activated: this.activated, quiescent: this.#quiescent,
      childAttached: this.#childKey !== null,
    };
  }
}
