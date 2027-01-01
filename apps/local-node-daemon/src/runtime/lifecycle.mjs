// Supervisor lifecycle state machine (plan v0.5 §4). Requested
// settings are recorded as requested; only provider-accepted
// identity lands in `accepted`. The record is a launch record,
// not proof of success: nothing is claimable before `active`,
// and every failure settles to `failed`, never to `active`.
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export const LifecycleState = Object.freeze({
  SPAWN_INTENT: "spawn_intent",
  LEASE_ACQUIRED: "lease_acquired",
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
    [S.LEASE_ACQUIRED, S.UNRESOLVED, S.FAILED]),
  [S.LEASE_ACQUIRED]: Object.freeze(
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
  [S.CLOSED]: Object.freeze([]),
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
 * verified + lease released/reconciled). A prior-version failed
 * record with no settlement record at all proves nothing about
 * a possibly-live child or held lease, so it stays blocking and
 * recovery reopens it into `unresolved` (FAILED -> UNRESOLVED).
 */
export const isSettledTerminalRecord = (record) => !!record &&
  !record.settlement?.unresolvedAcquire &&
  !record.settlement?.rejectedLease &&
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
  "agentId", "accountId", "profileId", "profileHomes",
  "homeIdentity", "accountHomeIdentity", "homeRef",
  "homeBareName", "codexHome", "cwd", "executable", "model",
  "policy",
]);
const POOL_PROFILE = /^tk[1-9][0-9]*$/;
const PROFILE_HOME_FIELDS = Object.freeze([
  "accountId", "homeIdentity", "accountHomeIdentity",
  "homeRef", "homeBareName", "codexHome", "rolloutPath",
]);

function validateProfileHomes(input) {
  if (input.profileHomes === undefined) return;
  const map = input.profileHomes;
  if (!isPlainObject(map)) {
    fail(RuntimeCode.INVALID_REQUESTED, "profileHomes");
  }
  const entries = Object.entries(map);
  if (entries.length === 0 || entries.length > 64) {
    fail(RuntimeCode.INVALID_REQUESTED, "profileHomes");
  }
  const homes = new Set(); const identities = new Set();
  for (const [profile, entry] of entries) {
    if (!POOL_PROFILE.test(profile) || !isPlainObject(entry) ||
        Object.keys(entry).some(
          (k) => !PROFILE_HOME_FIELDS.includes(k)) ||
        !isNonEmptyString(entry.accountId) ||
        !isNonEmptyString(entry.homeIdentity) ||
        !isNonEmptyString(entry.codexHome) ||
        !isNonEmptyString(entry.accountHomeIdentity) ||
        !isNonEmptyString(entry.homeRef) ||
        !isNonEmptyString(entry.homeBareName) ||
        homes.has(entry.codexHome) ||
        identities.has(entry.homeIdentity)) {
      fail(RuntimeCode.INVALID_REQUESTED, "profileHomes");
    }
    homes.add(entry.codexHome);
    identities.add(entry.homeIdentity);
  }
  if (input.profileId !== undefined && !map[input.profileId]) {
    fail(RuntimeCode.INVALID_REQUESTED, "profileHomes");
  }
}
const SECRET_KEY = /token|password|secret|credential|api[_-]?key/i;

/**
 * Validate + freeze the requested launch facts. Unknown fields
 * and anything secret-shaped are refused so a lease token or
 * credential can never be journaled as a "requested setting".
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
  if (input.profileId !== undefined &&
      !POOL_PROFILE.test(input.profileId ?? "")) {
    fail(RuntimeCode.INVALID_REQUESTED, "profileId");
  }
  for (const field of ["accountHomeIdentity", "homeRef",
      "homeBareName"]) {
    if (input[field] !== undefined &&
        !isNonEmptyString(input[field])) {
      fail(RuntimeCode.INVALID_REQUESTED, field);
    }
  }
  validateProfileHomes(input);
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
    // child, lease, attempts} / {code, turnId, atMs}.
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
