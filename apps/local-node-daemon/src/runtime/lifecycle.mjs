// Supervisor lifecycle state machine (plan v0.7 §4). Requested
// settings are recorded as requested; only provider-accepted
// identity lands in `accepted`. The record is a launch record,
// not proof of success: nothing is claimable before `active`,
// and every failure settles to `failed`, never to `active`.
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export const LifecycleState = Object.freeze({
  SPAWN_INTENT: "spawn_intent",
  ACCOUNT_RESERVED: "account_reserved",
  // Compat alias: the pre-account-groups name of the same
  // state. New records always carry "account_reserved"; a
  // persisted legacy "lease_acquired" record still
  // transitions (see LIFECYCLE_TRANSITIONS) so recovery can
  // settle it instead of wedging on an unknown state.
  LEASE_ACQUIRED: "account_reserved",
  CHILD_CREATED: "child_created",
  THREAD_ACKNOWLEDGED: "thread_acknowledged",
  REGISTERED: "registered",
  ACTIVE: "active",
  RETIRING: "retiring",
  // Exit/lease settlement unknown: NOT safely closed. A possibly
  // live child or held lease may remain; settlement is retried
  // from here and no successor may launch past it.
  UNRESOLVED: "unresolved",
  CLOSED: "closed",
  FAILED: "failed",
});

const S = LifecycleState;
// Forward path plus failure settlement from every non-terminal
// state. `retiring` may still fail (e.g. exit unverifiable) but
// a failed/closed record never moves again.
export const LIFECYCLE_TRANSITIONS = Object.freeze({
  [S.SPAWN_INTENT]: Object.freeze(
    [S.ACCOUNT_RESERVED, S.UNRESOLVED, S.FAILED]),
  [S.ACCOUNT_RESERVED]: Object.freeze(
    [S.CHILD_CREATED, S.UNRESOLVED, S.FAILED]),
  // Legacy persisted state name (Pool era); settlement and
  // recovery only, never minted by new launches.
  lease_acquired: Object.freeze(
    [S.CHILD_CREATED, S.UNRESOLVED, S.FAILED]),
  [S.CHILD_CREATED]: Object.freeze(
    [S.THREAD_ACKNOWLEDGED, S.UNRESOLVED, S.FAILED]),
  [S.THREAD_ACKNOWLEDGED]: Object.freeze(
    [S.REGISTERED, S.UNRESOLVED, S.FAILED]),
  [S.REGISTERED]: Object.freeze(
    [S.ACTIVE, S.RETIRING, S.UNRESOLVED, S.FAILED]),
  [S.ACTIVE]: Object.freeze([S.RETIRING, S.UNRESOLVED, S.FAILED]),
  [S.RETIRING]: Object.freeze([S.CLOSED, S.UNRESOLVED, S.FAILED]),
  // Self-transition persists repeated settlement attempts.
  [S.UNRESOLVED]: Object.freeze(
    [S.UNRESOLVED, S.RETIRING, S.CLOSED, S.FAILED]),
  // A closed record carrying unresolved delivery
  // uncertainty reopens into unresolved, never settled.
  [S.CLOSED]: Object.freeze([S.UNRESOLVED]),
  // Legacy failed records whose settlement was never proven are
  // reopened into unresolved by recovery, never treated closed.
  [S.FAILED]: Object.freeze([S.UNRESOLVED]),
});

export const isTerminalState = (state) =>
  state === S.CLOSED || state === S.FAILED;
export const isClaimableState = (state) => state === S.ACTIVE;

/**
 * Terminal AND settlement proven: the only safe-to-succeed end.
 * A `failed` record needs POSITIVE settlement evidence
 * (`settlement.unresolved === false`, written only after exit
 * verified + reservation released/reconciled). A prior-version
 * failed record with no settlement record at all proves nothing
 * about a possibly-live child or held reservation, so it stays
 * blocking and
 * recovery reopens it into `unresolved` (FAILED -> UNRESOLVED).
 */
/**
 * Delivery uncertainty disposition: a deliveryBlock is
 * settled only by exact canonical reconciliation or an
 * approved conditional handoff naming that attempt (§9.1).
 * Child exit / reservation release alone never settles it,
 * so CLOSED/FAILED + unresolved deliveryBlock still blocks
 * every successor.
 */
export const deliveryDispositionOf = (record) => {
  const block = record?.deliveryBlock;
  if (!block) return null;
  const disposition = record.settlement?.deliveryDisposition;
  if (!disposition ||
      disposition.attemptId !== block.attemptId ||
      !["reconciled", "handoff_quarantined"]
        .includes(disposition.kind)) {
    return null;
  }
  return disposition;
};

export const isSettledTerminalRecord = (record) => !!record &&
  !record.settlement?.unresolvedAcquire &&
  !record.settlement?.rejectedLease &&
  (!record.deliveryBlock || deliveryDispositionOf(record)) &&
  (record.state === S.CLOSED ||
    (record.state === S.FAILED &&
      record.settlement?.unresolved === false));

/** Any prior launch that must block a successor until reconciled. */
export const isBlockingPriorRecord = (record) =>
  !!record && !isSettledTerminalRecord(record);

export function canTransition(from, to) {
  return (LIFECYCLE_TRANSITIONS[from] ?? []).includes(to);
}

const REQUESTED_FIELDS = Object.freeze([
  "agentId", "accountId", "groupId", "accountGroups",
  "homeIdentity", "accountHomeIdentity", "homeRef",
  "homeBareName", "codexHome", "cwd", "executable", "model",
  "policy",
]);
const GROUP_FIELDS = Object.freeze(
  ["groupId", "binding", "accounts"]);
const GROUP_ACCOUNT_FIELDS = Object.freeze(["accountId", "home"]);

/**
 * Validate the declared account groups riding the request
 * (config v2, plan v0.7 §2/§6): the supervisor resolves the
 * reservation-selected account's home from exactly this
 * declaration, so a grant naming an account/home outside
 * it is refused pre-spawn. One accountId and one home
 * appear at most once across the declaration; the declared
 * current account must belong to the declared group.
 */
function validateAccountGroups(input) {
  if (input.accountGroups === undefined) return;
  const groups = input.accountGroups;
  if (!Array.isArray(groups) || groups.length === 0 ||
      groups.length > 32) {
    fail(RuntimeCode.INVALID_REQUESTED, "accountGroups");
  }
  const groupIds = new Set(); const accountIds = new Set();
  const homes = new Set();
  let declaredGroup = null;
  for (const group of groups) {
    if (!isPlainObject(group) ||
        Object.keys(group).some(
          (k) => !GROUP_FIELDS.includes(k)) ||
        !isNonEmptyString(group.groupId) ||
        groupIds.has(group.groupId) ||
        (group.binding !== undefined &&
          !isNonEmptyString(group.binding)) ||
        !Array.isArray(group.accounts) ||
        group.accounts.length > 64) {
      fail(RuntimeCode.INVALID_REQUESTED, "accountGroups");
    }
    groupIds.add(group.groupId);
    if (group.groupId === input.groupId) declaredGroup = group;
    for (const account of group.accounts) {
      if (!isPlainObject(account) ||
          Object.keys(account).some(
            (k) => !GROUP_ACCOUNT_FIELDS.includes(k)) ||
          !isNonEmptyString(account.accountId) ||
          !isNonEmptyString(account.home) ||
          accountIds.has(account.accountId) ||
          homes.has(account.home)) {
        fail(RuntimeCode.INVALID_REQUESTED, "accountGroups");
      }
      accountIds.add(account.accountId);
      homes.add(account.home);
    }
  }
  if (input.groupId !== undefined && !declaredGroup) {
    fail(RuntimeCode.INVALID_REQUESTED, "accountGroups");
  }
  if (declaredGroup && !declaredGroup.accounts.some(
      (a) => a.accountId === input.accountId)) {
    fail(RuntimeCode.INVALID_REQUESTED, "accountGroups");
  }
}
const SECRET_KEY = /token|password|secret|credential|api[_-]?key/i;

/**
 * Validate + freeze the requested launch facts. Unknown fields
 * and anything secret-shaped are refused so a reservation
 * token or credential can never be journaled as a "requested
 * setting". Pool-era profileId/profileHomes are unknown
 * fields here and refuse like any other.
 */
export function validateRequested(input) {
  if (!isPlainObject(input)) fail(RuntimeCode.INVALID_REQUESTED);
  for (const key of Object.keys(input)) {
    if (!REQUESTED_FIELDS.includes(key) || SECRET_KEY.test(key)) {
      fail(RuntimeCode.INVALID_REQUESTED, key);
    }
  }
  for (const field of ["agentId", "accountId", "homeIdentity",
    "codexHome", "cwd", "executable", "model", "policy"]) {
    if (!isNonEmptyString(input[field])) {
      fail(RuntimeCode.INVALID_REQUESTED, field);
    }
  }
  if (input.groupId !== undefined &&
      !isNonEmptyString(input.groupId)) {
    fail(RuntimeCode.INVALID_REQUESTED, "groupId");
  }
  for (const field of ["accountHomeIdentity", "homeRef",
      "homeBareName"]) {
    if (input[field] !== undefined &&
        !isNonEmptyString(input[field])) {
      fail(RuntimeCode.INVALID_REQUESTED, field);
    }
  }
  validateAccountGroups(input);
  return Object.freeze({ ...input });
}

/**
 * Mint the spawn_intent record. launchId + localSessionSequence
 * are local ordering facts only, never Relay generations (§3).
 */
export function createLaunchRecord({
  launchId, localSessionSequence, requested, configDigest, nowMs,
}) {
  if (!isNonEmptyString(launchId) ||
      !Number.isInteger(localSessionSequence) ||
      localSessionSequence < 1 ||
      !/^[0-9a-f]{64}$/.test(configDigest ?? "") ||
      !Number.isFinite(nowMs)) {
    fail(RuntimeCode.INVALID_REQUESTED, "launch_identity");
  }
  return {
    schemaVersion: 1,
    launchId,
    localSessionSequence,
    agentId: requested.agentId,
    state: S.SPAWN_INTENT,
    requested: { ...requested },
    configDigest,
    // Accepted facts start empty and are filled only from the
    // provider/registration responses, never copied across.
    accepted: null,
    child: null,
    lease: null,
    registration: null,
    failureCode: null,
    // Settlement/delivery uncertainty, persisted so a restart
    // cannot clear it: {unresolved, intendedTerminal, reason,
    // child, lease (reservation facts), attempts} /
    // {code, turnId, atMs}.
    settlement: null,
    deliveryBlock: null,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    history: [{ state: S.SPAWN_INTENT, atMs: nowMs }],
  };
}

/** Pure transition: returns a new record, input untouched. */
export function transitionRecord(record, to, patch = {}, nowMs) {
  if (!canTransition(record.state, to)) {
    fail(RuntimeCode.INVALID_TRANSITION, `${record.state}->${to}`);
  }
  if (!Number.isFinite(nowMs)) fail(RuntimeCode.INVALID_TRANSITION);
  // A patch may never rewrite identity or requested facts.
  for (const key of ["launchId", "localSessionSequence",
    "agentId", "requested", "configDigest", "createdAtMs"]) {
    if (key in patch) fail(RuntimeCode.INVALID_TRANSITION, key);
  }
  return {
    ...record,
    ...patch,
    state: to,
    updatedAtMs: nowMs,
    history: [...record.history, { state: to, atMs: nowMs }],
  };
}
