// Per-group registry state persistence + crash reconciliation
// (plan v0.7 §4): one JSON state file, one mutation lock and
// one reservations lock directory under each group's own
// stateRoot. Reconciliation is exact-owner only (PR #136
// P1-4): a reservation or orphan lock is quarantined with a
// binding barrier only when its recorded owner process is
// proven dead (see account-state-lock.mjs). A live or
// unprovable owner — another daemon, a CLI reader, a probe
// in flight — is left exactly as found: never adopted,
// never auto-released, never quarantined by a second load.
import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { normalizeBarrier, raiseBarrier }
  from "./account-group-barrier.mjs";
import { ownerLiveness } from "./account-state-lock.mjs";

export const STATE_FILE = "account-group-registry.json";
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);

export function emptyGroupState(groupId) {
  return { version: 1, groupId, revision: 0,
    epochByAccount: {}, accounts: {}, reservations: {},
    barriers: {}, settledAttempts: {} };
}

export const groupStatePath = (group) =>
  join(group.stateRoot, STATE_FILE);
export const groupMutationLockPath = (group) =>
  join(group.stateRoot, "account-group-registry.lock");
export const reservationLockPath = (group, accountId) =>
  join(group.stateRoot, "reservations", `${accountId}.lock`);

/**
 * Atomic publish: unique tmp + fsync + rename, or the guard
 * port. The caller holds the group mutation lock and has
 * re-read the latest revision inside it, so the revision
 * bump is a compare-and-swap on the durable state, never a
 * whole-state overwrite of a concurrent writer.
 */
export function persistGroupState(group, state, publishFile) {
  state.revision += 1;
  const body = `${JSON.stringify(state, null, 2)}\n`;
  fs.mkdirSync(group.stateRoot, { recursive: true, mode: 0o700 });
  if (publishFile) {
    publishFile(groupStatePath(group), body);
    return;
  }
  const tmp = `${groupStatePath(group)}.tmp-${process.pid}-` +
    randomUUID();
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  const fd = fs.openSync(tmp, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, groupStatePath(group));
}

/** Plain latest-revision read; no reconciliation, no write. */
export function readGroupState(group) {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(groupStatePath(group), "utf8"));
    if (parsed?.version !== 1 ||
        parsed.groupId !== group.groupId) {
      fail("account_group_registry_invalid");
    }
    return { ...emptyGroupState(group.groupId), ...parsed };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return emptyGroupState(group.groupId);
    }
    throw err;
  }
}

function quarantine(state, reservation, nowMs) {
  let dirty = false;
  if (reservation.state !== "unresolved") {
    reservation.state = "unresolved";
    reservation.reason = "reservation_crash_recovery";
    dirty = true;
  }
  const account = state.accounts[reservation.accountId] ??
    (state.accounts[reservation.accountId] = {});
  if (account.status !== "quarantined") {
    account.status = "quarantined";
    dirty = true;
  }
  if (reservation.binding) {
    // Held process ownership even when a delivery barrier
    // for the same attempt already exists: raise/refresh
    // it so settlement/handoff cannot treat exit as proven
    // (P1-2), inside B's exact-owner gate (P1-4).
    const before = JSON.stringify(
      state.barriers[reservation.binding] ?? null);
    raiseBarrier(state, reservation,
      reservation.reason ?? "reservation_crash_recovery",
      nowMs, reservation.attemptId ?? null);
    if (JSON.stringify(
        state.barriers[reservation.binding]) !== before) {
      dirty = true;
    }
  }
  return dirty;
}

function lockOwner(group, accountId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(
      reservationLockPath(group, accountId), "utf8"));
    if (!isPlain(parsed)) return null;
    // Reservation locks carry `owner`; probe locks carry a
    // flat pid/processStart. Both are exact-owner records.
    return isPlain(parsed.owner) ? parsed.owner : parsed;
  } catch { return null; }
}

/**
 * Load one group, reconciling only proven-dead owners.
 * Returns {state, dirty}; the caller persists when dirty,
 * inside the group mutation lock. Live/unknown owners and
 * in-flight probe locks are untouched, and only this
 * group's own scope is ever reconciled.
 */
export function loadGroupState(group, nowMs) {
  const state = readGroupState(group);
  let dirty = false;
  let lockFiles = [];
  try {
    lockFiles = fs.readdirSync(
      join(group.stateRoot, "reservations"));
  } catch { /* no reservations yet */ }
  for (const file of lockFiles) {
    if (!file.endsWith(".lock")) continue;
    const accountId = file.slice(0, -".lock".length);
    if (state.reservations[accountId]) continue;
    const owner = lockOwner(group, accountId);
    // Orphan lock: crash between exclusive create and
    // registry publish, or a probe holding the home. Only a
    // proven-dead owner reconciles; a live probe or an
    // unprovable owner keeps the home fenced as found.
    if (ownerLiveness(owner) !== "dead") continue;
    state.reservations[accountId] = {
      reservationId: null, accountId, launchId: null,
      binding: group.binding, epoch: null,
      state: "unresolved", childCreated: true,
      createdAtMs: nowMs, heartbeatAtMs: null,
      reason: "reservation_crash_recovery",
    };
    dirty = true;
  }
  for (const reservation of Object.values(state.reservations)) {
    if (reservation.state === "unresolved") {
      // Already settled as unresolved by its owner: keep the
      // quarantine/barrier facts complete, idempotently.
      dirty = quarantine(state, reservation, nowMs) || dirty;
      continue;
    }
    if (ownerLiveness(reservation.owner) !== "dead") {
      continue; // live or unprovable owner: not ours to touch
    }
    dirty = quarantine(state, reservation, nowMs) || dirty;
  }
  for (const binding of Object.keys(state.barriers ?? {})) {
    normalizeBarrier(state, binding);
  }
  state.settledAttempts ??= {};
  return { state, dirty };
}
