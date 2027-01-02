// Local reservation client (plan v0.7 §4/§9.4): the
// supervisor-facing lease port, backed entirely by the
// account-group registry — no Pool endpoint, credential,
// lease token or tkN profile anywhere on this path. Mapping:
// lease acquire -> exclusive reservation create, activate ->
// thread_acknowledged+registered, renew -> heartbeat epoch,
// release -> only after verifyExit, rejected-lease recovery
// -> unresolved/quarantine + reconciliation barrier.
//
// Claimable lock: `claimable` is false until the quota
// probe is qualified on Windows (probe.qualified); acquire
// then refuses before any reservation exists. There is no
// fake quota fallback. Acquire is idempotent per launchId
// so a lost grant response replays to the same reservation.
import { refreshGroupQuota, refreshQuotaSnapshot }
  from "./quota-observation.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function createReservationClient({
  registry, binding, probe = null, tracker = null,
  now = () => Date.now(), claimable = false,
  heartbeatTtlMs = 120_000, renewAfterSeconds = 60,
}) {
  let current = null; // {group, account, reservation}

  const grantOf = (snapshot) => ({
    ok: true,
    leaseId: current.reservation.reservationId,
    // Memory-only fencing token for the supervisor port; the
    // durable record is the registry reservation + epoch.
    token: `reservation:${current.reservation.epoch}:` +
      current.reservation.reservationId,
    accountId: current.account.accountId,
    groupId: current.group.groupId,
    epoch: current.reservation.epoch,
    home: current.account.home,
    expiresAtMs: now() + heartbeatTtlMs,
    renewAfterSeconds,
    profileStatus: snapshot?.status ?? "unknown",
    quotaRemainingPercent: snapshot?.remainingPercent ?? null,
    quotaObservedAtMs: snapshot?.observedAtMs ?? null,
  });

  async function reprobe() {
    const { snapshot, code } = await refreshQuotaSnapshot({
      registry, group: current.group,
      account: current.account, probe });
    if (!snapshot || code !== null) {
      tracker?.clear();
      fail(code ?? "quota_unknown");
    }
    tracker?.observe(snapshot, {
      reservationId: current.reservation.reservationId });
    return snapshot;
  }

  return Object.freeze({
    get claimable() { return claimable === true && probe !== null; },
    get current() { return current; },

    async acquire({ launchId } = {}) {
      if (!claimable || typeof probe !== "function") {
        fail("account_group_claimable_locked");
      }
      // Idempotent replay for the same launch: the exact
      // reservation already created, never a second one.
      if (current &&
          current.reservation.launchId === launchId) {
        return grantOf(current.snapshot);
      }
      if (current) fail("account_reserved");
      const group = registry.groupForBinding(binding);
      if (!group) fail("account_group_unknown");
      const snapshots = await refreshGroupQuota(
        { registry, group, probe });
      const reserved = registry.reserve(
        { binding, launchId, snapshots });
      if (!reserved.ok) fail(reserved.code);
      current = { group: reserved.group,
        account: reserved.account,
        reservation: reserved.reservation,
        snapshot: reserved.snapshot };
      tracker?.observe(reserved.snapshot, {
        reservationId: reserved.reservation.reservationId });
      return grantOf(reserved.snapshot);
    },

    async activate({ leaseId } = {}) {
      if (!current || leaseId !== current.reservation.reservationId) {
        fail("reservation_fencing");
      }
      const marked = registry.markActivated({
        reservationId: leaseId,
        epoch: current.reservation.epoch });
      if (!marked.ok) fail(marked.code);
      current.reservation = marked.reservation;
      const snapshot = await reprobe();
      current.snapshot = snapshot;
      return grantOf(snapshot);
    },

    async renew({ leaseId } = {}) {
      if (!current || leaseId !== current.reservation.reservationId) {
        fail("reservation_fencing");
      }
      const beat = registry.heartbeat({
        reservationId: leaseId,
        epoch: current.reservation.epoch });
      if (!beat.ok) fail(beat.code);
      current.reservation = beat.reservation;
      const snapshot = await reprobe();
      current.snapshot = snapshot;
      return grantOf(snapshot);
    },

    /** Wiring/supervisor hook: a child now owns this home. */
    markChildCreated() {
      if (!current) return { ok: false, code: "reservation_unknown" };
      const marked = registry.markChildCreated({
        reservationId: current.reservation.reservationId,
        epoch: current.reservation.epoch });
      if (marked.ok) current.reservation = marked.reservation;
      return marked;
    },

    async quiesce({ leaseId } = {}) {
      return { ok: true, leaseId: leaseId ?? null,
        quiesced: true, local: true };
    },

    /**
     * Release only on verified exit (exitProof.verified), or
     * explicit no-child proof when no child was created.
     * Unproven release quarantines instead of freeing.
     */
    async release({ leaseId, exitProof = null } = {}) {
      if (!current || leaseId !== current.reservation.reservationId) {
        fail("reservation_fencing");
      }
      const proof = exitProof ??
        (current.reservation.childCreated !== true
          ? { childCreated: false } : null);
      const result = registry.release({
        reservationId: leaseId,
        epoch: current.reservation.epoch, exitProof: proof });
      if (!result.ok) fail(result.code);
      const released = { ok: true, leaseId,
        accountId: current.account.accountId,
        epoch: current.reservation.epoch };
      current = null;
      tracker?.clear();
      return released;
    },

    async fail({ leaseId, outcome = "launch_failed" } = {}) {
      if (!current || leaseId !== current.reservation.reservationId) {
        fail("reservation_fencing");
      }
      const result = registry.markUnresolved({
        reservationId: leaseId, reason: outcome });
      tracker?.clear();
      fail(result.code);
    },

    /** Recovery inspection: registry facts, admits no quota. */
    async accountStatus(accountId) {
      const group = registry.groupForBinding(binding);
      const status = registry.status()
        .find((g) => g.groupId === group?.groupId);
      const account = status?.accounts.find(
        (a) => a.accountId === accountId) ?? null;
      return { ok: account !== null, accountId,
        status: account?.status ?? "unknown",
        reserved: account?.reserved ?? false,
        quotaObservationValid: false };
    },

    // Supervisor recovery port name for accountStatus.
    async profile(accountId) {
      return this.accountStatus(accountId);
    },
  });
}
