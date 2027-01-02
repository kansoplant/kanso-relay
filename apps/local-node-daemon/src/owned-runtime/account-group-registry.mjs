// Account-group registry + local reservation (plan v0.7
// §2/§4/§9.1/§9.2/§9.4): replaces the Pool lease with a
// durable per-group record. One account, at most one active
// reservation (exclusive lock file + registry record naming
// accountId/launchId/epoch/heartbeat). A reservation is
// released only after verified child exit (or explicit proof
// no child was created); anything unresolved quarantines the
// account and raises a reconciliation barrier on the binding
// so an in-doubt attempt is never replayed on a replacement
// account. Each group persists under its own stateRoot, so
// touching group A never rewrites group B.
import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  groupForBinding, normalizeQuotaSnapshot,
  quotaSnapshotBlocker, selectAccount,
} from "./account-groups.mjs";
import {
  approveHandoffIn, barrierBlockerIn, raiseBarrier,
  settleBarrierIn,
} from "./account-group-barrier.mjs";
import {
  emptyGroupState, loadGroupState, persistGroupState,
  reservationLockPath,
} from "./account-group-state.mjs";
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isNonEmptyString = (v) => typeof v === "string" && v !== "";


export class AccountGroupRegistry {
  #groups; #now; #uuid; #publishFile; #ensureDir;
  #states = new Map(); // groupId -> registry state
  #loaded = false;

  constructor({ groups, now = () => Date.now(),
    uuid = randomUUID, publishFile = null, ensureDir = null }) {
    if (!Array.isArray(groups) || groups.length === 0) {
      fail("account_groups_config_invalid");
    }
    this.#groups = groups;
    this.#now = now;
    this.#uuid = uuid;
    this.#publishFile = publishFile;
    // Protected creation boundary when wired (Windows DACL).
    this.#ensureDir = ensureDir ??
      ((dir) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 }));
  }

  get groups() { return this.#groups; }

  #lockPath(group, accountId) {
    return reservationLockPath(group, accountId);
  }

  #persist(group) {
    this.#ensureDir(group.stateRoot);
    persistGroupState(group,
      this.#states.get(group.groupId), this.#publishFile);
  }

  // Load + reconcile crash leftovers before any spawn: a
  // surviving reservation/lock is unresolved ownership,
  // never adopted or auto-released; account quarantines
  // and the binding barrier rises until settlement.
  load() {
    for (const group of this.#groups) {
      const { state, dirty } = loadGroupState(group, this.#now());
      this.#states.set(group.groupId, state);
      if (dirty) this.#persist(group);
    }
    this.#loaded = true;
    return this;
  }

  #ensureLoaded() { if (!this.#loaded) this.load(); }

  /** Swap in a re-read config; state files stay untouched. */
  refreshGroups(groups) {
    this.#ensureLoaded();
    this.#groups = groups;
    for (const group of groups) {
      if (!this.#states.has(group.groupId)) {
        this.#states.set(group.groupId, emptyGroupState(group.groupId));
      }
    }
  }

  groupForBinding(binding) {
    return groupForBinding(this.#groups, binding);
  }

  #groupState(groupId) {
    this.#ensureLoaded();
    const group = this.#groups.find((g) => g.groupId === groupId);
    if (!group) fail("account_group_unknown");
    return { group, state: this.#states.get(groupId) };
  }

  #accountState(state, accountId) {
    return state.accounts[accountId] ??
      (state.accounts[accountId] = { status: "login_required" });
  }

  /** Record probe snapshot; identity mismatch quarantines. */
  recordQuotaSnapshot(groupId, rawSnapshot) {
    const snapshot = normalizeQuotaSnapshot(rawSnapshot);
    const { group, state } = this.#groupState(groupId);
    const account = group.accounts.find(
      (a) => a.accountId === snapshot?.accountId);
    if (!account) fail("account_unknown");
    const record = this.#accountState(state, account.accountId);
    if (isNonEmptyString(snapshot.providerIdentityHash) &&
        record.providerIdentityHash &&
        record.providerIdentityHash !==
          snapshot.providerIdentityHash) {
      record.status = "quarantined";
      record.quarantineReason = "provider_identity_mismatch";
      this.#persist(group);
      return { ok: false, code: "provider_identity_mismatch" };
    }
    if (isNonEmptyString(snapshot.providerIdentityHash)) {
      record.providerIdentityHash = snapshot.providerIdentityHash;
    }
    record.quotaSnapshot = snapshot;
    const blocker = quotaSnapshotBlocker(
      snapshot, this.#now(), account.accountId);
    if (record.status !== "quarantined" &&
        record.status !== "disabled") {
      if (blocker === null) record.status = "ready";
      else if (blocker === "quota_exhausted") {
        record.status = "exhausted";
      } else if (blocker === "auth_required") {
        record.status = "login_required";
      }
    }
    this.#persist(group);
    return { ok: blocker === null, code: blocker,
      status: record.status };
  }

  /** Registered provider identity hash, or null (internal). */
  providerIdentityHash(groupId, accountId) {
    const { state } = this.#groupState(groupId);
    return state.accounts[accountId]?.providerIdentityHash ?? null;
  }

  setAccountStatus(groupId, accountId, status) {
    const { group, state } = this.#groupState(groupId);
    if (!group.accounts.some((a) => a.accountId === accountId)) {
      fail("account_unknown");
    }
    this.#accountState(state, accountId).status = status;
    this.#persist(group);
  }

  #maps(group, state, snapshots) {
    const states = new Map(Object.entries(state.accounts));
    const reservations = new Map(
      Object.entries(state.reservations));
    const snaps = snapshots ?? new Map(Object.entries(
      state.accounts).map(([id, r]) => [id, r.quotaSnapshot]));
    return { states, reservations, snapshots: snaps };
  }

  /** Selection inside the binding's group only. */
  selectForBinding(binding, { snapshots = null } = {}) {
    this.#ensureLoaded();
    const group = this.groupForBinding(binding);
    if (!group) return { ok: false, code: "account_group_unknown" };
    const barrier = this.barrierBlocker(binding);
    if (barrier) return { ok: false, code: barrier };
    const state = this.#states.get(group.groupId);
    return selectAccount({ group, nowMs: this.#now(),
      ...this.#maps(group, state, snapshots) });
  }

  // Select + exclusively reserve: lock file O_EXCL before
  // the registry record publishes; pre-existing refuses.
  reserve({ binding, launchId, snapshots = null }) {
    if (!isNonEmptyString(launchId)) fail("launch_id_invalid");
    const selected = this.selectForBinding(binding, { snapshots });
    if (!selected.ok) return selected;
    const { group, account, snapshot } = selected;
    const state = this.#states.get(group.groupId);
    const epoch = (state.epochByAccount[account.accountId] ?? 0) + 1;
    const reservation = {
      reservationId: this.#uuid(), accountId: account.accountId,
      groupId: group.groupId, launchId, binding, epoch,
      state: "reserved", childCreated: false, activated: false,
      attemptId: null, createdAtMs: this.#now(),
      heartbeatAtMs: this.#now(),
    };
    this.#ensureDir(join(group.stateRoot, "reservations"));
    let fd;
    try {
      fd = fs.openSync(this.#lockPath(group, account.accountId),
        "wx", 0o600);
    } catch {
      return { ok: false, code: "account_reserved" };
    }
    try {
      fs.writeFileSync(fd, `${JSON.stringify(reservation)}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    state.epochByAccount[account.accountId] = epoch;
    state.reservations[account.accountId] = reservation;
    this.#accountState(state, account.accountId).lastUsedAtMs =
      this.#now();
    this.#persist(group);
    return { ok: true, group, account, snapshot, reservation };
  }

  #findReservation(reservationId) {
    this.#ensureLoaded();
    for (const group of this.#groups) {
      const state = this.#states.get(group.groupId);
      for (const reservation of Object.values(state.reservations)) {
        if (reservation.reservationId === reservationId) {
          return { group, state, reservation };
        }
      }
    }
    return null;
  }

  reservationById(reservationId) {
    return this.#findReservation(reservationId)?.reservation ?? null;
  }

  /** Heartbeat renews only the exact epoch; disable fences. */
  heartbeat({ reservationId, epoch }) {
    const found = this.#findReservation(reservationId);
    if (!found || found.reservation.epoch !== epoch) {
      return { ok: false, code: "reservation_fencing" };
    }
    const { group, reservation } = found;
    if (reservation.state === "unresolved") {
      return { ok: false, code: "reservation_unresolved" };
    }
    const account = group.accounts.find(
      (a) => a.accountId === reservation.accountId);
    if (!group.enabled) {
      return { ok: false, code: "account_group_disabled" };
    }
    if (!account?.enabled) {
      return { ok: false, code: "account_disabled" };
    }
    reservation.heartbeatAtMs = this.#now();
    this.#persist(group);
    return { ok: true, reservation };
  }

  markChildCreated({ reservationId, epoch }) {
    const found = this.#findReservation(reservationId);
    if (!found || found.reservation.epoch !== epoch) {
      return { ok: false, code: "reservation_fencing" };
    }
    found.reservation.childCreated = true;
    found.reservation.state = "child_created";
    this.#persist(found.group);
    return { ok: true, reservation: found.reservation };
  }

  markActivated({ reservationId, epoch }) {
    const found = this.#findReservation(reservationId);
    if (!found || found.reservation.epoch !== epoch) {
      return { ok: false, code: "reservation_fencing" };
    }
    found.reservation.activated = true;
    found.reservation.state = "active";
    this.#persist(found.group);
    return { ok: true, reservation: found.reservation };
  }

  /**
   * Release only on verified exit. exitProof is
   * {verified:true} after verifyExit, or
   * {childCreated:false} proving no child ever spawned.
   * Anything else keeps the reservation and quarantines.
   */
  release({ reservationId, epoch, exitProof }) {
    const found = this.#findReservation(reservationId);
    if (!found || found.reservation.epoch !== epoch) {
      return { ok: false, code: "reservation_fencing" };
    }
    const { group, state, reservation } = found;
    const proven = exitProof?.verified === true ||
      (reservation.childCreated !== true &&
        exitProof?.childCreated === false);
    if (!proven) {
      return this.markUnresolved({ reservationId,
        reason: "exit_unverified" });
    }
    delete state.reservations[reservation.accountId];
    try {
      fs.unlinkSync(this.#lockPath(group, reservation.accountId));
    } catch { /* lock already gone; registry record ruled */ }
    this.#persist(group);
    return { ok: true, released: true, reservation };
  }

  /** Unresolved settlement: quarantine + binding barrier. */
  markUnresolved({ reservationId, attemptId = null, reason }) {
    const found = this.#findReservation(reservationId);
    if (!found) return { ok: false, code: "reservation_unknown" };
    const { group, state, reservation } = found;
    reservation.state = "unresolved";
    reservation.reason = reason ?? "settlement_unresolved";
    if (attemptId) reservation.attemptId = attemptId;
    this.#accountState(state, reservation.accountId).status =
      "quarantined";
    raiseBarrier(state, reservation, reservation.reason,
      this.#now());
    this.#persist(group);
    return { ok: false, code: "reservation_unresolved",
      reservation };
  }

  /** Barrier blocker for new claims on a binding, or null. */
  barrierBlocker(binding, opts = {}) {
    this.#ensureLoaded();
    for (const group of this.#groups) {
      const blocker = barrierBlockerIn(
        this.#states.get(group.groupId), binding, opts);
      if (blocker) return blocker;
    }
    return null;
  }

  /** Settle the old attempt with a matching receipt. */
  settleBarrier(binding, args) {
    this.#ensureLoaded();
    for (const group of this.#groups) {
      const state = this.#states.get(group.groupId);
      if (!state.barriers[binding]) continue;
      const result = settleBarrierIn(state, binding, args);
      if (!result.ok) return result;
      const reservation = state.reservations[result.accountId];
      if (reservation?.launchId === args.launchId) {
        delete state.reservations[result.accountId];
        try {
          fs.unlinkSync(this.#lockPath(group, result.accountId));
        } catch { /* already gone */ }
      }
      this.#persist(group);
      return result;
    }
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }

  /** Owner/Hanah-approved handoff (plan §9.1); see barrier. */
  approveHandoff(binding, args) {
    this.#ensureLoaded();
    for (const group of this.#groups) {
      const state = this.#states.get(group.groupId);
      if (!state.barriers[binding]) continue;
      const result = approveHandoffIn(
        state, binding, args, this.#now());
      if (result.ok) this.#persist(group);
      return result;
    }
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }

  /** Redacted status: labels/states/quota, no homes/identity. */
  status() {
    this.#ensureLoaded();
    return Object.freeze(this.#groups.map((group) => {
      const state = this.#states.get(group.groupId);
      return Object.freeze({
        groupId: group.groupId, binding: group.binding,
        enabled: group.enabled, revision: state.revision,
        accounts: Object.freeze(group.accounts.map((account) => {
          const record = state.accounts[account.accountId] ?? {};
          const snapshot = record.quotaSnapshot ?? null;
          return Object.freeze({
            accountId: account.accountId, label: account.label,
            enabled: account.enabled,
            status: record.status ?? "login_required",
            reserved: Boolean(
              state.reservations[account.accountId]),
            quotaRemainingPercent:
              snapshot?.remainingPercent ?? null,
            quotaObservedAtMs: snapshot?.observedAtMs ?? null,
            quotaFresh: snapshot !== null &&
              quotaSnapshotBlocker(snapshot, this.#now(),
                account.accountId) === null,
          });
        })),
        barriers: Object.freeze(Object.values(state.barriers)
          .map((b) => Object.freeze({
            binding: b.binding, accountId: b.accountId,
            state: b.state, reason: b.reason }))),
      });
    }));
  }
}
