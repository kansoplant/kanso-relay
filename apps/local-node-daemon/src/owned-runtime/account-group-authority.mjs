// Composition authority over the local account reservation
// (plan v0.7 §4/§9.4): replaces the Pool authority. The
// supervisor owns the reservation; the delivery sidecar
// observes it through check / checkLease / readiness /
// snapshot. Field names poolLeaseRef/expectedPoolLeaseRef
// and composition.pool are retained composition/journal
// port shapes: they are persisted in the durable journal,
// submit permits and registration cache of the shared
// local-daemon package, so renaming them is a journal
// migration, not a rename (ADR-0053). Values are the local
// reservationId and reservation epoch. Claimable is false
// until the quota probe is Windows-qualified, so every
// surface refuses with account_group_claimable_locked and no
// quota is ever synthesized. Unknown/stale/exhausted quota,
// a disabled account/group, or a reconciliation barrier
// refuse at claim time and at the final gate alike.
export class AccountGroupAuthority {
  #getSupervisor; #getBinding; #registry; #tracker; #now;
  #claimable; #binding; #refreshAuthority;

  constructor({ getSupervisor, getBinding, registry,
    tracker = null, binding = null, claimable = false,
    now = () => Date.now(), refreshAuthority = null }) {
    this.#getSupervisor = getSupervisor;
    this.#getBinding = getBinding;
    this.#registry = registry;
    this.#tracker = tracker;
    this.#binding = binding;
    this.#claimable = claimable === true;
    this.#now = now;
    this.#refreshAuthority = refreshAuthority;
  }

  get claimable() { return this.#claimable; }

  #lease() {
    return this.#getSupervisor()?.status()?.lease ?? null;
  }

  #reservation() {
    const lease = this.#lease();
    if (!lease?.leaseId || !this.#registry) return null;
    return this.#registry.reservationById(lease.leaseId);
  }

  #blocker({ leaseId = null, epoch = null } = {}) {
    // Consume the current validated config revision at
    // the ownership boundary first (P1-5): a CLI disable
    // lands here before claim and final frame alike.
    const refreshed = this.#refreshAuthority?.();
    if (refreshed?.code) {
      return { ok: false, outcome: "refused",
        code: refreshed.code };
    }
    if (!this.#claimable) {
      return { ok: false, outcome: "refused",
        code: "account_group_claimable_locked" };
    }
    const binding = this.#getBinding();
    const lease = this.#lease();
    const reservation = this.#reservation();
    if (!binding?.active || !lease || !reservation) {
      return { ok: false, outcome: "refused",
        code: "reservation_unknown" };
    }
    if (reservation.state === "unresolved") {
      return { ok: false, outcome: "refused",
        code: "reservation_unresolved" };
    }
    const facts = this.#registry.accountAuthorityFacts(
      lease.leaseId);
    if (!facts?.groupEnabled) {
      return { ok: false, outcome: "refused",
        code: "account_group_disabled" };
    }
    if (!facts.accountEnabled || facts.status === "disabled") {
      return { ok: false, outcome: "refused",
        code: "account_disabled" };
    }
    if (facts.status === "quarantined") {
      return { ok: false, outcome: "refused",
        code: "account_quarantined" };
    }
    if (!lease.healthy) {
      return { ok: false, outcome: "refused",
        code: "reservation_unhealthy" };
    }
    if (this.#now() >= lease.expiresAtMs) {
      return { ok: false, outcome: "waiting",
        code: "reservation_expired" };
    }
    if (leaseId !== null && leaseId !== lease.leaseId) {
      return { ok: false, outcome: "refused",
        code: "reservation_fencing" };
    }
    if (epoch !== null && epoch !== undefined &&
        epoch !== reservation.epoch) {
      return { ok: false, outcome: "refused",
        code: "reservation_fencing" };
    }
    const barrier = this.#registry.barrierBlocker(
      this.#binding ?? binding.recipientId, {
        accountId: reservation.accountId,
        launchId: reservation.launchId,
        epoch: reservation.epoch });
    if (barrier) {
      return { ok: false, outcome: "refused", code: barrier };
    }
    // Machine ownership (P1-R2-5): a duplicate reservation
    // for this binding written by a disjoint config (or
    // before the catalog existed) never passes readiness
    // alongside the catalog owner.
    const machineCode =
      typeof this.#registry.machineOwnershipBlocker ===
        "function"
        ? this.#registry.machineOwnershipBlocker(
            reservation.reservationId)
        : null;
    if (machineCode) {
      return { ok: false, outcome: "refused",
        code: machineCode };
    }
    // Absent tracker/method is unknown; a real tracker
    // returning null is the positive verdict (fresh quota
    // bound to exactly this account + reservation) and must
    // pass. Any other non-string verdict fails closed.
    const quotaCode =
      typeof this.#tracker?.blockerFor === "function"
        ? this.#tracker.blockerFor({
          accountId: reservation.accountId,
          reservationId: reservation.reservationId })
        : "quota_unknown";
    if (quotaCode !== null) {
      return { ok: false, outcome: "waiting",
        code: typeof quotaCode === "string" && quotaCode
          ? quotaCode : "quota_unknown" };
    }
    return null;
  }

  #validUntilMs() {
    const observation = this.#tracker?.observation();
    return Math.min(this.#lease().expiresAtMs,
      observation?.validUntilMs ?? this.#now());
  }

  /** Journal checker port (pre_intent / recheck). */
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
      return denied("account_binding_mismatch");
    }
    const blocker = this.#blocker({
      leaseId: request.expectedPoolLeaseRef ?? null,
      epoch: request.expectedFencingEpoch ?? null,
    });
    if (blocker) return denied(blocker.code);
    const lease = this.#lease();
    const reservation = this.#reservation();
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
      fencingEpoch: reservation.epoch,
      expiresAtMs: this.#validUntilMs(),
    };
  }

  /** Adapter fencing port; runs at pre_intent and final_gate. */
  checkLease({ leaseId, epoch, homeIdentity,
    registrationId } = {}) {
    const binding = this.#getBinding();
    if (!binding?.active ||
        registrationId !== binding.registrationId ||
        homeIdentity !== binding.homeIdentity) {
      return { ok: false, outcome: "refused",
        code: "reservation_fencing" };
    }
    const blocker = this.#blocker({ leaseId, epoch });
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
    const blocker = this.#blocker();
    if (blocker) return blocker;
    return { ok: true, homeIdentity };
  }

  snapshot() {
    const binding = this.#getBinding();
    const lease = this.#lease();
    if (!binding || !lease) return Object.freeze([]);
    const reservation = this.#reservation();
    const observation = this.#tracker?.observation() ?? null;
    const blocker = this.#blocker();
    return Object.freeze([Object.freeze({
      homeIdentity: binding.homeIdentity,
      registrationId: binding.registrationId,
      epoch: reservation?.epoch ?? lease.epoch,
      accountId: reservation?.accountId ?? null,
      groupId: reservation?.groupId ?? null,
      profileStatus: observation?.status ?? null,
      quotaRemainingPercent: observation?.percent ?? null,
      quotaObservedAtMs: observation?.observedAtMs ?? null,
      quotaFresh: blocker === null,
      leased: blocker === null,
      held: blocker !== null,
      claimable: this.#claimable && blocker === null,
    })]);
  }
}
