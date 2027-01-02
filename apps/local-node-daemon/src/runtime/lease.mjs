// Reservation ownership (plan v0.7 §4/§9.4) over the local
// account-group registry: acquire (registry selects inside
// the binding's group; durable epoch) -> activate -> renew
// (heartbeat) -> local quiesce -> release after verified
// exit, proof forwarded. Invalid grants settle by exact
// release or retain unhealthy with a rejected receipt,
// never launch. Ambiguous acquire: bounded idempotent
// replay, then background reconciliation. Token memory-
// only; `lease` is the supervisor port name. Client grant
// names the selected account/group/home/homeFacts/epoch.
import { randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";
import {
  DEFINITIVE_ACQUIRE_CODES, RECONCILE_DELAYS_MS, grantProblem,
  quotaClaimBlocker, settleReceipt,
} from "./lease-acquire.mjs";
import {
  approveDeliveryHandoff, buildLeaseSnapshot,
  leaseAuthorityBlocker, markDeliveryUnresolved,
  rejectedReceipt, settleDelivery,
} from "./lease-barrier.mjs";
export class LeaseOwnership {
  #client; #now; #setTimer; #clearTimer; #onFailure; #uuid;
  #timer = null; #token = null; #childKey = null;
  #quiescent = false; #quiesceReceipt = null;
  #binding = null; #activation = null;
  #accountId = null; #groupId = null; #home = null;
  #homeFacts = null;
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
  get accountId() { return this.#accountId; }
  get groupId() { return this.#groupId; }
  get home() { return this.#home; }
  get homeFacts() { return this.#homeFacts; }

  get epoch() { return this.lease?.epoch ?? null; }
  get unresolvedAcquire() {
    return this.#unresolved ? { ...this.#unresolved } : null; }
  // Rejected receipt (no token) for durable settlement.
  get rejectedLease() {
    return this.#rejected ? { ...this.#rejected } : null; }
  /** Refuse a held reservation pre-spawn (e.g. unmapped home). */
  markRejected(reason) {
    if (!this.lease) return;
    this.#markRejected({ leaseId: this.lease.leaseId,
      accountId: this.#accountId, groupId: this.#groupId,
      epoch: this.lease.epoch,
      expiresAtMs: this.lease.expiresAtMs }, reason);
    this.healthy = false; this.failureCode = reason;
  }
  #markRejected(grant, reason, requestId = null) {
    this.#rejected = rejectedReceipt(
      grant, reason, requestId, this.#now()) ?? this.#rejected;
  }
  #retain(grant, binding) {
    this.#token = isNonEmptyString(grant.token) ? grant.token : null;
    this.#binding = binding;
    this.#accountId = grant.accountId ?? null;
    this.#groupId = grant.groupId ?? null;
    this.#home = grant.home ?? null;
    this.#homeFacts = grant.homeFacts ?? null;
    const renewAfterSeconds = Number.isFinite(grant.renewAfterSeconds)
      && grant.renewAfterSeconds > 0 ? grant.renewAfterSeconds : 60;
    this.lease = { leaseId: grant.leaseId,
      epoch: Number.isSafeInteger(grant.epoch) ? grant.epoch : null,
      expiresAtMs: Number.isFinite(grant.expiresAtMs)
        ? grant.expiresAtMs : this.#now(),
      renewAfterSeconds, renewals: 0 };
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
    const timer = this.#setTimer(() => void step(),
      RECONCILE_DELAYS_MS[0]);
    timer?.unref?.();
  }
  async acquire({ agentId, accountId, groupId = null,
    launchId, homeIdentity = null }) {
    if (this.lease || this.#unresolved) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED, "held"); }
    const binding = { agentId, accountId, groupId, launchId,
      homeIdentity };
    const requestId = this.#uuid();
    let grant = null; let lastCode = null;
    // Bounded same-requestId replays: a lost response
    // replays to the original reservation (idempotent per
    // launchId), never a second one.
    for (let attempt = 0; attempt < 3 && !grant; attempt += 1) {
      try {
        grant = await this.#client.acquire({ ...binding, requestId });
      } catch (err) {
        lastCode = err?.code ?? null;
        if (DEFINITIVE_ACQUIRE_CODES.has(lastCode)) {
          fail(RuntimeCode.LEASE_ACQUIRE_FAILED, lastCode);
        }
      }
      // Incomplete receipt may still be real: replay first.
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
      expectedGroupId: groupId ?? null, requireToken: true,
      requireReservation: true, nowMs: this.#now() });
    if (problem) {
      // Settle this exact reservation or retain it
      // unhealthy; the invalid grant is never launched.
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
    this.#accountId = grant.accountId; this.#groupId = grant.groupId;
    this.#home = grant.home;
    this.#homeFacts = grant.homeFacts ?? null;
    this.lease = { leaseId: grant.leaseId, epoch: grant.epoch,
      expiresAtMs: grant.expiresAtMs,
      renewAfterSeconds: grant.renewAfterSeconds, renewals: 0 };
    this.healthy = true;
    this.#schedule();
    return this.snapshot();
  }

  // Activate against the exact registration; identity must
  // match the grant.
  async activate({ registrationId, sessionGeneration,
    registrationGeneration }) {
    if (!this.lease || this.#activation || !this.healthy) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "state");
    }
    let res;
    try {
      res = await this.#client.activate({
        leaseId: this.lease.leaseId, token: this.#token,
        accountId: this.#accountId, groupId: this.#groupId,
        epoch: this.lease.epoch, launchId: this.#binding.launchId,
        registrationId, sessionGeneration, registrationGeneration });
    } catch { fail(RuntimeCode.LEASE_ACTIVATION_FAILED); }
    if (res?.ok !== true ||
        (res.leaseId != null && res.leaseId !== this.lease.leaseId) ||
        (res.accountId != null && res.accountId !== this.#accountId) ||
        (res.epoch != null && res.epoch !== this.lease.epoch) ||
        ["quota_exhausted", "exhausted", "auth_required",
          "login_required"].includes(res.profileStatus)) {
      fail(RuntimeCode.LEASE_ACTIVATION_FAILED, "receipt");
    }
    this.#activation = { registrationId, sessionGeneration,
      registrationGeneration };
    return this.snapshot();
  }
  #schedule() {
    this.#stopTimer();
    if (!this.lease || this.#releasing) return;
    this.#timer = this.#setTimer(() => {
      this.#timer = null; void this.renewOnce();
    }, this.lease.renewAfterSeconds * 1000);
    this.#timer?.unref?.();
  }

  #stopTimer() {
    if (this.#timer !== null) this.#clearTimer(this.#timer);
    this.#timer = null;
  }
  #failRenewal(code) {
    const first = this.healthy;
    this.healthy = false;
    this.failureCode = code;
    // Claims stop now; only a corroborated renewal restores.
    this.#schedule();
    if (first) this.#onFailure(code);
    return { ok: false, code };
  }
  renewOnce() {
    if (!this.lease) return Promise.resolve(
      { ok: false, code: RuntimeCode.LEASE_RENEW_FAILED });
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
          accountId: this.#accountId, epoch: this.lease.epoch });
        const problem = grantProblem(grant, {
          expectedLeaseId: this.lease.leaseId,
          expectedAccountId: this.#accountId,
          expectedGroupId: this.#groupId,
          expectedEpoch: this.lease.epoch, nowMs: this.#now() });
        if (problem) fail(RuntimeCode.LEASE_RENEW_FAILED, problem);
      } catch {
        return this.#failRenewal(RuntimeCode.LEASE_RENEW_FAILED);
      } finally { this.#renewInFlight = null; }
      this.lease.expiresAtMs = grant.expiresAtMs;
      this.lease.renewAfterSeconds = grant.renewAfterSeconds;
      this.lease.renewals += 1;
      if (this.#activation) {
        this.healthy = true; this.failureCode = null; }
      this.#schedule();
      return { ok: true, expiresAtMs: grant.expiresAtMs,
        renewals: this.lease.renewals };
    })();
    return this.#renewInFlight;
  }
  attachChild(childKey) { // one child per reservation, ever
    if (!this.lease || !this.healthy || !isNonEmptyString(childKey) ||
        (this.#childKey !== null && this.#childKey !== childKey)) {
      fail(RuntimeCode.LEASE_SECOND_CHILD); }
    this.#childKey = childKey;
  }

  // Record child creation in the durable reservation
  // before resume: release then requires verified exit
  // proof. A client that cannot record it refuses launch.
  markChildCreated() {
    if (!this.lease || this.#childKey === null) {
      fail(RuntimeCode.LEASE_SECOND_CHILD, "child_unattached");
    }
    if (typeof this.#client.markChildCreated !== "function") {
      return { ok: true, recorded: false }; }
    const marked = this.#client.markChildCreated({
      leaseId: this.lease.leaseId, accountId: this.#accountId,
      epoch: this.lease.epoch });
    if (marked?.ok !== true) {
      fail(RuntimeCode.LEASE_ACQUIRE_FAILED,
        marked?.code ?? "child_created_unrecorded");
    }
    return { ok: true, recorded: true };
  }

  markDeliveryUnresolved(args = {}) {
    return markDeliveryUnresolved(
      this.#client, this.lease?.leaseId, args); }
  deliveryBarrier() {
    return this.#client.barrierStatus?.() ?? null; }
  settledDeliveryAttempt(attemptId) {
    return this.#client.settledAttempt?.(attemptId) ?? null; }
  settleDelivery(args = {}) {
    return settleDelivery(this.#client, args); }
  approveDeliveryHandoff(args = {}) {
    return approveDeliveryHandoff(this.#client, args); }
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
  authorityBlocker() {
    return leaseAuthorityBlocker(this.#client, {
      leaseId: this.lease?.leaseId ?? null,
      accountId: this.#accountId, epoch: this.epoch,
      launchId: this.#binding?.launchId ?? null }); }
  claimBlocker(quota = {}) { // fresh bound quota required
    // Authority recheck (disable/quarantine/barrier/home
    // drift) at claim + final frame, before quota.
    const authority = leaseAuthorityBlocker(this.#client, {
      leaseId: this.lease?.leaseId ?? null,
      accountId: this.#accountId, epoch: this.epoch,
      launchId: this.#binding?.launchId ?? null });
    if (authority) return authority;
    if (!this.lease || !this.healthy) return "lease_unhealthy";
    if (!this.#activation) return "lease_not_activated";
    if (this.#quiescent || this.#releasing) return "lease_quiescent";
    if (this.#now() >= this.lease.expiresAtMs) {
      return "lease_expired"; }
    return quotaClaimBlocker({ ...quota,
      expectedLeaseId: quota.quotaLeaseId != null ||
        quota.quotaAccountId != null ? this.lease.leaseId : null,
      expectedAccountId: quota.quotaLeaseId != null ||
        quota.quotaAccountId != null ? this.#accountId : null,
    }, this.#now());
  }

  // Release after quiescence + verified exit only; the
  // exit proof ({verified:true} / {childCreated:false})
  // rides to the registry. No explicit proof: the
  // attached-child fact decides.
  async release({ childExited, outcome = "closed",
    exitProof = null } = {}) {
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
          accountId: this.#accountId, epoch: this.lease.epoch,
          exitProof: exitProof ?? (this.#childKey !== null
            ? { verified: true } : { childCreated: false }),
          requestId: this.#uuid() });
    } catch { res = null; }
    this.#releasing = false;
    if (res?.ok !== true || res.leaseId !== leaseId) {
      this.#schedule(); // renewal resumes during settlement
      return { ok: false, retained: true,
        code: RuntimeCode.LEASE_RELEASE_REFUSED };
    }
    this.#stopTimer();
    this.lease = null; this.#token = null; this.#binding = null;
    this.#activation = null; this.#accountId = null;
    this.#groupId = null; this.#home = null;
    this.#homeFacts = null; this.#rejected = null;
    this.healthy = false;
    return { ok: true, leaseId };
  }
  snapshot() {
    return buildLeaseSnapshot({ lease: this.lease,
      accountId: this.#accountId, groupId: this.#groupId,
      home: this.#home, homeFacts: this.#homeFacts,
      healthy: this.healthy, failureCode: this.failureCode,
      activated: this.activated, quiescent: this.#quiescent,
      childAttached: this.#childKey !== null,
      unresolvedAcquire: this.unresolvedAcquire,
      rejectedLease: this.rejectedLease });
  }
}
