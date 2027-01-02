// Account-group registry + local reservation (plan v0.7
// §2/§4/§9.1/§9.2/§9.4): replaces the Pool lease with a
// durable per-group record; one account, at most one active
// reservation (exclusive lock file + record naming account,
// launch, epoch, heartbeat, exact owner). Release needs
// verified child exit; unresolved quarantines + barriers
// the binding (transitions in account-group-transitions).
//
// Concurrency boundary (PR #136 P1-3/P1-4): every mutation
// is a read-modify-publish transaction inside the durable
// group mutation lock(s), re-reading the latest revision
// inside the lock, so independent config readers can never
// overwrite each other's reservations. Cross-group facts
// transact over all groups in one sorted lock order; reads
// re-read the latest revision; load reconciles only
// proven-dead owners (account-group-state.mjs). Barrier
// settlement/handoff (P1-2) and disable propagation
// (P1-5) run inside the same transaction boundary;
// canonical verifiers are injected, absent = fail closed.
//
// Machine boundary (P1-R2-4/P1-R2-5): canonical-home /
// provider-identity uniqueness and recipient-binding
// ownership are claimed in the machine-scoped catalog
// (account-machine-catalog.mjs, root derived from the OS
// user profile, never from config/stateRoot), inside the
// group transaction, so disjoint configs share one
// ownership boundary. Reserve creation lives in
// account-group-reserve.mjs (ES-21/ES-22).
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { groupForBinding } from "./account-groups.mjs";
import {
  heartbeatTx, markActivatedTx, markChildCreatedTx,
  markUnresolvedTx, releaseTx,
} from "./account-group-transitions.mjs";
import { selectFromStates }
  from "./account-group-selection.mjs";
import {
  machineOwnershipBlocker, reserveTx,
} from "./account-group-reserve.mjs";
import {
  AccountMachineCatalog, machineCatalogRoot,
} from "./account-machine-catalog.mjs";
import {
  accountAuthorityFacts, approveHandoff, barrierBlockerFor,
  barrierFor, settleBarrier, settledAttemptFor,
} from "./account-group-reconciliation.mjs";
import {
  buildGroupStatus, recordQuotaSnapshotTx,
} from "./account-group-status.mjs";
import {
  groupMutationLockPath, loadGroupState, persistGroupState,
  readGroupState,
} from "./account-group-state.mjs";
import {
  currentOwner, withStateLocks,
} from "./account-state-lock.mjs";
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isNonEmptyString = (v) => typeof v === "string" && v !== "";
const clone = (v) => v == null ? v : structuredClone(v);

export class AccountGroupRegistry {
  #groups; #now; #uuid; #publishFile; #ensureDir;
  #createExclusiveFile; #platform; #owner;
  #verifyReceipt; #verifyHandoff; #machineCatalog;
  #states = new Map(); // groupId -> registry state
  #loaded = false;
  #dirty = null; // Set<groupId> inside a transaction

  constructor({ groups, now = () => Date.now(),
    uuid = randomUUID, publishFile = null, ensureDir = null,
    createExclusiveFile = null, platform = process.platform,
    ownerId = null, verifyReconciliationReceipt = null,
    verifyHandoffApproval = null }) {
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
    this.#createExclusiveFile = createExclusiveFile;
    this.#verifyReceipt = verifyReconciliationReceipt;
    this.#verifyHandoff = verifyHandoffApproval;
    this.#platform = platform;
    this.#owner = currentOwner(ownerId ?? randomUUID());
    // One machine catalog for every config of this OS
    // user; deliberately not a constructor/config option,
    // so a disjoint config cannot point it elsewhere.
    // Creation is lazy (first claim), construction and
    // status reads write nothing outside the stateRoots.
    this.#machineCatalog = new AccountMachineCatalog({
      root: machineCatalogRoot(),
      ensureDir: (dir) => this.#ensureDir(dir),
      publishFile: this.#publishFile,
      lockOpts: this.#lockOpts(), now: this.#now });
  }

  get groups() { return this.#groups; }
  get owner() { return this.#owner; }
  // Internal diagnostic only; never in status/logs.
  get machineCatalogRoot() { return this.#machineCatalog.root; }

  #lockOpts() {
    return { owner: this.#owner,
      createExclusiveFile: this.#createExclusiveFile,
      ensureDir: (dir) => this.#ensureDir(dir) };
  }

  #publish(group) {
    this.#ensureDir(group.stateRoot);
    persistGroupState(group,
      this.#states.get(group.groupId), this.#publishFile);
  }

  #markDirty(group) {
    if (!this.#dirty) fail("account_registry_transaction_required");
    this.#dirty.add(group.groupId);
  }

  // Read-modify-publish under the groups' mutation locks:
  // re-read latest revision inside, publish dirty groups
  // before releasing. Throws publish nothing.
  #transact(groups, fn) {
    this.#ensureLoaded();
    for (const g of groups) this.#ensureDir(g.stateRoot);
    const locks = groups.map((g) => groupMutationLockPath(g));
    return withStateLocks(locks, this.#lockOpts(), () => {
      for (const group of groups) {
        this.#states.set(group.groupId, readGroupState(group));
      }
      const outerDirty = this.#dirty;
      this.#dirty = new Set();
      try {
        const result = fn();
        for (const group of groups) {
          if (this.#dirty.has(group.groupId)) this.#publish(group);
        }
        return result;
      } finally { this.#dirty = outerDirty; }
    });
  }

  // Load + reconcile proven-dead owners before any spawn.
  // A live owner's reservation (another reader/daemon) is
  // left exactly as found.
  load() {
    for (const group of this.#groups) {
      this.#ensureDir(group.stateRoot);
      withStateLocks([groupMutationLockPath(group)],
        this.#lockOpts(), () => {
          const { state, dirty } =
            loadGroupState(group, this.#now());
          this.#states.set(group.groupId, state);
          if (dirty) this.#publish(group);
        });
    }
    this.#loaded = true;
    return this;
  }

  #ensureLoaded() { if (!this.#loaded) this.load(); }

  // Latest published revision for reads (atomic rename
  // publish: each file read is one whole revision).
  #refresh() {
    this.#ensureLoaded();
    if (this.#dirty) return; // inside a transaction
    for (const group of this.#groups) {
      this.#states.set(group.groupId, readGroupState(group));
    }
  }

  /** Swap in a re-read validated config (P1-5): enabled
   * flags and added groups/accounts take effect at once
   * at the latest revision. A changed binding, stateRoot
   * or existing account home refuses (authority change,
   * not a refresh) instead of rebinding durable state. */
  refreshGroups(groups) {
    if (this.#loaded) {
      for (const group of groups) {
        const prior = this.#groups.find(
          (g) => g.groupId === group.groupId);
        if (!prior) continue;
        if (prior.binding !== group.binding ||
            prior.stateRoot !== group.stateRoot) {
          fail("account_group_authority_changed");
        }
        for (const account of group.accounts) {
          const before = prior.accounts.find(
            (a) => a.accountId === account.accountId);
          if (before && before.home !== account.home) {
            fail("account_group_authority_changed");
          }
        }
      }
    }
    this.#groups = groups;
    if (this.#loaded) this.#refresh();
    return { ok: true };
  }

  groupForBinding(binding) {
    return groupForBinding(this.#groups, binding);
  }

  #groupOrFail(groupId) {
    const group = this.#groups.find((g) => g.groupId === groupId);
    if (!group) fail("account_group_unknown");
    return group;
  }

  #accountState(state, accountId) {
    return state.accounts[accountId] ??
      (state.accounts[accountId] = { status: "login_required" });
  }

  recordQuotaSnapshot(groupId, rawSnapshot) {
    return recordQuotaSnapshotTx(
      this.#ctx(), this.#groupOrFail(groupId), rawSnapshot);
  }

  /** Registered provider identity hash, or null (internal). */
  providerIdentityHash(groupId, accountId) {
    this.#groupOrFail(groupId);
    this.#refresh();
    return this.#states.get(groupId)
      .accounts[accountId]?.providerIdentityHash ?? null;
  }

  setAccountStatus(groupId, accountId, status) {
    const group = this.#groupOrFail(groupId);
    if (!group.accounts.some((a) => a.accountId === accountId)) {
      fail("account_unknown");
    }
    this.#transact([group], () => {
      const state = this.#states.get(groupId);
      this.#accountState(state, accountId).status = status;
      this.#markDirty(group);
    });
  }

  /** Selection in the binding's group only; an approved
   * handoff pins exact account/epoch/launch (P1-2). */
  selectForBinding(binding, { snapshots = null,
    launchId = null } = {}) {
    this.#refresh();
    return selectFromStates({ groups: this.#groups,
      states: this.#states, binding, snapshots, launchId,
      nowMs: this.#now(), platform: this.#platform,
      machineClaims: this.#machineCatalog.liveClaims() });
  }

  // Select + exclusively reserve (account-group-reserve):
  // binding ownership is claimed in the machine catalog
  // inside the all-group transaction, so a second live
  // launch for one binding refuses (P1-R2-5) instead of
  // taking a different account.
  reserve({ binding, launchId, snapshots = null }) {
    if (!isNonEmptyString(launchId)) fail("launch_id_invalid");
    this.#ensureLoaded();
    return reserveTx(this.#ctx(),
      { binding, launchId, snapshots });
  }

  #unlinkLockIf(lockPath, reservationId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (parsed?.reservationId !== reservationId) return;
      fs.unlinkSync(lockPath);
    } catch { /* gone or not ours */ }
  }

  #locateReservation(reservationId) {
    this.#refresh();
    for (const group of this.#groups) {
      const state = this.#states.get(group.groupId);
      for (const reservation of Object.values(state.reservations)) {
        if (reservation.reservationId === reservationId) {
          return { group, reservation };
        }
      }
    }
    return null;
  }

  // Unified context for transitions / reconciliation /
  // status: one transaction boundary, latest-revision
  // reads, injected canonical verifiers (P1-2).
  #ctx() {
    return { groups: () => this.#groups, states: this.#states,
      refresh: () => this.#refresh(),
      transact: (g, fn) => this.#transact(g, fn),
      markDirty: (g) => this.#markDirty(g),
      now: this.#now, ownerId: this.#owner.ownerId,
      owner: this.#owner, uuid: this.#uuid,
      ensureDir: (dir) => this.#ensureDir(dir),
      createExclusiveFile: this.#createExclusiveFile,
      machineCatalog: this.#machineCatalog,
      platform: this.#platform,
      locate: (id) => this.#locateReservation(id),
      findReservation: (id) => {
        const found = this.#locateReservation(id);
        return found ? { ...found,
          state: this.#states.get(found.group.groupId) } : null;
      },
      nextEpoch: (g, a) => this.nextEpoch(g, a),
      verifyReceipt: this.#verifyReceipt,
      verifyHandoff: this.#verifyHandoff,
      unlinkLockIf: (p, id) => this.#unlinkLockIf(p, id),
      accountState: (s, id) => this.#accountState(s, id) };
  }

  /** Next reservation epoch for an account (handoff pin). */
  nextEpoch(groupId, accountId) {
    this.#groupOrFail(groupId);
    this.#refresh();
    const state = this.#states.get(groupId);
    return (state.epochByAccount[accountId] ?? 0) + 1;
  }

  reservationById(reservationId) {
    return clone(
      this.#locateReservation(reservationId)?.reservation ?? null);
  }

  /** Machine-ownership verdict (account-group-reserve). */
  machineOwnershipBlocker(reservationId) {
    return machineOwnershipBlocker(this.#ctx(), reservationId);
  }

  #ownedTransition(args, transition) {
    const blocker =
      this.machineOwnershipBlocker(args?.reservationId);
    if (blocker && blocker !== "reservation_unknown") {
      return { ok: false, code: blocker };
    }
    return transition(this.#ctx(), args);
  }
  heartbeat(args) {
    return this.#ownedTransition(args, heartbeatTx); }
  markChildCreated(args) {
    return this.#ownedTransition(args, markChildCreatedTx); }
  markActivated(args) {
    return this.#ownedTransition(args, markActivatedTx); }
  release(args) {
    const result = releaseTx(this.#ctx(), args);
    // Verified-exit release deletes the machine binding
    // claim with the reservation, reopening the binding
    // at once; unresolved release keeps it standing.
    if (result.ok && result.reservation?.binding) {
      this.#machineCatalog.releaseBindingClaim({
        binding: result.reservation.binding,
        reservationId: args.reservationId });
    }
    return result;
  }
  markUnresolved(args) { return markUnresolvedTx(this.#ctx(), args); }
  barrierBlocker(binding, opts = {}) {
    return barrierBlockerFor(this.#ctx(), binding, opts);
  }
  barrierFor(binding) { return barrierFor(this.#ctx(), binding); }
  settledAttempt(binding, attemptId) {
    return settledAttemptFor(this.#ctx(), binding, attemptId); }
  accountAuthorityFacts(reservationId) {
    return accountAuthorityFacts(this.#ctx(), reservationId);
  }
  // Settlement/handoff inside the all-group transaction:
  // publish only on a verified verdict (P1-2 + P1-4).
  settleBarrier(binding, args = {}) {
    const result = this.#transact(this.#groups,
      () => settleBarrier(this.#ctx(), binding, args));
    // Settlement deletes the old attempt's machine binding
    // claim (exact launch/account/epoch match only, so a
    // handoff replacement claim is never removed).
    if (result.ok) {
      this.#machineCatalog.releaseBindingClaim({ binding,
        launchId: args.launchId, accountId: args.accountId,
        epoch: args.epoch });
    }
    return result;
  }
  approveHandoff(binding, args = {}) {
    return this.#transact(this.#groups,
      () => approveHandoff(this.#ctx(), binding, args));
  }
  status() { return buildGroupStatus(this.#ctx()); }
}
