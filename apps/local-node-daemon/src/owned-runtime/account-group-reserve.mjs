// Reservation creation (plan v0.7 §4, PR #136
// P1-R2-5), split from the registry (ES-21/ES-22): the
// registry owns the transaction boundary (durable locks,
// latest-revision re-read, publish); this module owns
// select + claim + reserve as one atomic step. Selection
// refuses a binding that already has a live owner (local
// reservation or machine-catalog claim), and the catalog
// claim for identity/home/binding lands inside the same
// group transaction before the per-account lock file and
// registry record publish — so two readers, two accounts
// or two disjoint configs can never both reserve one
// recipient binding. Per-account exclusion (O_EXCL lock
// file) is unchanged. A catalog claim whose group publish
// never lands goes stale by reservation absence, never
// blocks a retry forever.
import fs from "node:fs";
import { join } from "node:path";
import {
  accountHomeKey, selectFromStates,
} from "./account-group-selection.mjs";
import {
  claimBarrierHandoff, normalizeBarrier,
} from "./account-group-barrier.mjs";
import { reservationLockPath }
  from "./account-group-state.mjs";

const clone = (v) => v == null ? v : structuredClone(v);

/**
 * Select + exclusively reserve, atomically over all
 * groups in the caller's config plus the machine
 * catalog. Returns the selection refusal, a catalog
 * refusal (binding_reserved / duplicate_*), or
 * { ok, group, account, snapshot, reservation }.
 */
export function reserveTx(ctx, { binding, launchId,
  snapshots = null }) {
  let createdLock = null;
  try {
    return ctx.transact(ctx.groups(), () => {
      const selected = selectFromStates({
        groups: ctx.groups(), states: ctx.states, binding,
        snapshots, launchId, nowMs: ctx.now(),
        platform: ctx.platform,
        machineClaims: ctx.machineCatalog.liveClaims() });
      if (!selected.ok) return selected;
      const { group, account, snapshot } = selected;
      const state = ctx.states.get(group.groupId);
      const epoch =
        (state.epochByAccount[account.accountId] ?? 0) + 1;
      const reservation = {
        reservationId: ctx.uuid(),
        accountId: account.accountId, groupId: group.groupId,
        launchId, binding, epoch, owner: ctx.owner,
        state: "reserved", childCreated: false,
        activated: false, attemptId: null,
        createdAtMs: ctx.now(), heartbeatAtMs: ctx.now(),
      };
      // Durable binding + identity ownership first: a
      // second live launch for this binding, or an
      // identity/home owned by another config, refuses
      // before any lock file or registry record exists.
      // An approved conditional handoff in this registry
      // may supersede its own binding claim only.
      const home = accountHomeKey(account, ctx.platform);
      const claim = ctx.machineCatalog.claimReservation({
        binding, reservationId: reservation.reservationId,
        launchId, epoch, accountId: account.accountId,
        groupId: group.groupId, stateRoot: group.stateRoot,
        canonicalHomeKey: home.canonicalHomeKey,
        inodeKey: home.inodeKey,
        providerIdentityHash:
          snapshot?.providerIdentityHash ?? null,
        owner: ctx.owner,
      }, { allowBindingSupersede:
        selected.handoffApproved === true });
      if (!claim.ok) {
        if (claim.code.startsWith("duplicate_")) {
          const record = ctx.accountState(
            state, account.accountId);
          record.status = "quarantined";
          record.quarantineReason = claim.code;
          ctx.markDirty(group);
        }
        return { ok: false, code: claim.code };
      }
      ctx.ensureDir(join(group.stateRoot, "reservations"));
      const lockPath =
        reservationLockPath(group, account.accountId);
      try {
        if (ctx.createExclusiveFile) {
          ctx.createExclusiveFile(lockPath,
            `${JSON.stringify(reservation)}\n`);
        } else {
          const fd = fs.openSync(lockPath, "wx", 0o600);
          try {
            fs.writeFileSync(fd,
              `${JSON.stringify(reservation)}\n`);
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
        }
      } catch (err) {
        if (err?.code === "EEXIST") {
          return { ok: false, code: "account_reserved" };
        }
        throw err;
      }
      createdLock = { lockPath,
        reservationId: reservation.reservationId };
      // Handoff claim is atomic with the replacement
      // reservation publish: exact launch/account/epoch
      // only may proceed for new work (P1-2).
      const barrier = normalizeBarrier(state, binding);
      if (barrier?.state === "handoff_approved") {
        const claimed = claimBarrierHandoff(state, binding,
          { accountId: account.accountId, launchId, epoch },
          ctx.now());
        if (!claimed.ok) {
          ctx.unlinkLockIf(lockPath,
            reservation.reservationId);
          createdLock = null;
          return claimed;
        }
      }
      state.epochByAccount[account.accountId] = epoch;
      state.reservations[account.accountId] = reservation;
      ctx.accountState(state, account.accountId)
        .lastUsedAtMs = ctx.now();
      ctx.markDirty(group);
      return { ok: true, group, account, snapshot,
        reservation: clone(reservation) };
    });
  } catch (err) {
    // Publish failed after lock create: remove only our
    // exact lock so no orphan owner claim remains. The
    // catalog binding claim goes stale by reservation
    // absence in the referenced registry.
    if (createdLock) ctx.unlinkLockIf(
      createdLock.lockPath, createdLock.reservationId);
    throw err;
  }
}

/**
 * Machine-ownership verdict for one reservation, or null
 * when this exact reservation owns its binding (and its
 * identity/home claim matches). A reservation written
 * before the catalog existed adopts the claim atomically
 * if free; a live foreign claim refuses, so duplicate
 * reservations from disjoint configs can never both
 * heartbeat/activate/pass readiness. Release and
 * unresolved settlement are never gated by this.
 */
export function machineOwnershipBlocker(ctx, reservationId) {
  const found = ctx.locate(reservationId);
  if (!found) return "reservation_unknown";
  const { group, reservation } = found;
  const account = group.accounts.find(
    (a) => a.accountId === reservation.accountId);
  if (!account) return "account_unknown";
  try {
    const state = ctx.states.get(group.groupId);
    const record = state.accounts[reservation.accountId] ?? {};
    const home = accountHomeKey(account, ctx.platform);
    const hash = record.providerIdentityHash ??
      record.quotaSnapshot?.providerIdentityHash ?? null;
    const live = ctx.machineCatalog.liveClaims();
    const bindingClaim = live.bindings[reservation.binding];
    if (bindingClaim?.reservationId === reservationId) {
      // Exact binding owner: still refuse if the
      // identity/home claim has since been taken by a
      // foreign account (pre-catalog reservation).
      const foreign = (c) => c &&
        (c.accountId !== reservation.accountId ||
          c.groupId !== group.groupId ||
          c.canonicalHomeKey !== home.canonicalHomeKey);
      if (hash && foreign(live.identities.find(
        (c) => c.providerIdentityHash === hash))) {
        return "duplicate_provider_identity";
      }
      if (foreign(live.homes.find(
        (c) => c.canonicalHomeKey === home.canonicalHomeKey))) {
        return "duplicate_home";
      }
      return null; // exact owner: no write on hot path
    }
    const claim = ctx.machineCatalog.claimReservation({
      binding: reservation.binding, reservationId,
      launchId: reservation.launchId, epoch: reservation.epoch,
      accountId: reservation.accountId,
      groupId: group.groupId, stateRoot: group.stateRoot,
      canonicalHomeKey: home.canonicalHomeKey,
      inodeKey: home.inodeKey, providerIdentityHash: hash,
      owner: reservation.owner ?? ctx.owner });
    return claim.ok ? null : claim.code;
  } catch (err) {
    return err?.code ?? "account_machine_catalog_invalid";
  }
}
