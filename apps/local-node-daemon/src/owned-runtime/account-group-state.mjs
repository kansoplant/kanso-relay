// Per-group registry state persistence + crash reconciliation
// (plan v0.7 §4): one JSON state file and one reservations
// lock directory under each group's own stateRoot. A
// reservation or lock file surviving from a previous process
// is unresolved ownership — quarantined with a binding
// barrier, never adopted, never auto-released.
import fs from "node:fs";
import { join } from "node:path";
import { raiseBarrier } from "./account-group-barrier.mjs";

export const STATE_FILE = "account-group-registry.json";
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function emptyGroupState(groupId) {
  return { version: 1, groupId, revision: 0,
    epochByAccount: {}, accounts: {}, reservations: {},
    barriers: {} };
}

export const groupStatePath = (group) =>
  join(group.stateRoot, STATE_FILE);
export const reservationLockPath = (group, accountId) =>
  join(group.stateRoot, "reservations", `${accountId}.lock`);

/** Atomic publish: tmp + fsync + rename, or the guard port. */
export function persistGroupState(group, state, publishFile) {
  state.revision += 1;
  const body = `${JSON.stringify(state, null, 2)}\n`;
  fs.mkdirSync(group.stateRoot, { recursive: true, mode: 0o700 });
  if (publishFile) {
    publishFile(groupStatePath(group), body);
    return;
  }
  const tmp = `${groupStatePath(group)}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  const fd = fs.openSync(tmp, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, groupStatePath(group));
}

/**
 * Load one group, reconciling crash leftovers. Returns
 * {state, dirty}; the caller persists when dirty.
 */
export function loadGroupState(group, nowMs) {
  let state = emptyGroupState(group.groupId);
  try {
    const parsed = JSON.parse(
      fs.readFileSync(groupStatePath(group), "utf8"));
    if (parsed?.version !== 1 ||
        parsed.groupId !== group.groupId) {
      fail("account_group_registry_invalid");
    }
    state = { ...emptyGroupState(group.groupId), ...parsed };
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  let dirty = false;
  let lockFiles = [];
  try {
    lockFiles = fs.readdirSync(
      join(group.stateRoot, "reservations"));
  } catch { /* no reservations yet */ }
  for (const file of lockFiles) {
    if (!file.endsWith(".lock")) continue;
    const accountId = file.slice(0, -".lock".length);
    if (!state.reservations[accountId]) {
      // Crash between exclusive lock create and registry
      // publish: ownership ambiguous, quarantine fail-closed.
      state.reservations[accountId] = {
        reservationId: null, accountId, launchId: null,
        binding: group.binding, epoch: null,
        state: "unresolved", childCreated: true,
        createdAtMs: nowMs, heartbeatAtMs: null,
        reason: "reservation_crash_recovery",
      };
      dirty = true;
    }
  }
  for (const reservation of Object.values(state.reservations)) {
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
    if (reservation.binding &&
        !state.barriers[reservation.binding]) {
      raiseBarrier(state, reservation,
        "reservation_crash_recovery", nowMs);
      dirty = true;
    }
  }
  return { state, dirty };
}
