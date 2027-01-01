// Composition Pool authority over the supervisor-owned lease
// (plan v0.5 §5): the supervisor acquires/renews/releases the
// Pool lease; the delivery sidecar observes it through this
// adapter, which implements the exact external-authority
// surface composition wiring requires (check / checkLease /
// readiness / snapshot) over the same lease state. It never
// acquires a second lease and never substitutes the in-memory
// reference Pool: without a healthy supervisor lease every
// surface refuses, and known-zero/unknown quota holds at
// every phase including the final gate.
export class OwnedPoolAuthority {
  #getSupervisor; #getBinding; #quotaProvider; #now;

  /**
   * getBinding() -> {registrationId, registrationGeneration,
   *   sessionGeneration, recipientId, homeRef, homeIdentity,
   *   active} or null before registration/finalization.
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

  #quotaBlocker() {
    const quota = this.#quotaProvider();
    if (!Number.isFinite(quota)) {
      return { ok: false, outcome: "waiting", code: "quota_unknown" };
    }
    if (quota <= 0) {
      return { ok: false, outcome: "waiting", code: "quota_exhausted" };
    }
    return null;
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
      expiresAtMs: lease.expiresAtMs,
    };
  }

  /** Adapter fencing port; runs at pre_intent and final_gate. */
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
    return { ok: true, validUntilMs: this.#lease().expiresAtMs };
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
    return Object.freeze([Object.freeze({
      homeIdentity: binding.homeIdentity,
      registrationId: binding.registrationId,
      epoch: lease.epoch,
      leased: lease.healthy && this.#now() < lease.expiresAtMs,
      held: !lease.healthy,
    })]);
  }
}
