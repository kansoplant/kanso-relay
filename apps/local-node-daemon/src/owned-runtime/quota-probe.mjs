// Read-only quota probe (plan v0.7 §5 + §9.3, slice B).
// AgentWorkforce has no account-selection-by-usage layer and
// Pool is gone, so the daemon measures quota itself through
// the app-server of the account's OWN home:
// `account/read` (identity, §9.2) + `account/rateLimits/read`
// (quota), never a turn. The connection below reuses the
// proven newline-delimited JSON-RPC framing of
// provider-connection.mjs (initialize -> initialized, id
// correlation, bounded request timeout) but its request
// surface is an allowlist of exactly those read methods, so
// no turn/thread frame can be written through it at all.
//
// One owner per home: a probe runs either under the
// account's exclusive probe-lock/reservation (no session
// active) or over the supervisor-owned connection of the
// active session — never a second app-server racing the
// session for the same home.
//
// Parse is fail-closed: missing window, wrong
// windowDurationMins, unknown shape, stale or exhausted all
// refuse. Freshness cap 600s, future skew cap 5s, checked
// again before claim and synchronously before the final
// frame (quotaGate / quotaFrameGate). The snapshot is
// stamped with the real probe completion time, never a
// fetch/refresh time. The exact wire shape at the pinned
// provider still needs Windows qualification (§9.3); until
// then an unexpected shape is quota_unknown, by design.
import {
  identityVerdict, providerIdentityFromAccountRead,
} from "./account-identity.mjs";

const isPlain = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function fail(code, extra = {}) {
  const e = new Error(code); e.code = code;
  Object.assign(e, extra); throw e;
}

/** Freshness cap: a snapshot older than this never claims. */
export const QUOTA_MAX_AGE_MS = 600_000;
/** Bounded future clock skew tolerated on probe stamps. */
export const QUOTA_MAX_FUTURE_SKEW_MS = 5_000;
/** Required provider windows (observed windowDurationMins). */
export const QUOTA_REQUIRED_WINDOWS = Object.freeze([
  Object.freeze({ name: "primary", windowDurationMins: 300 }),
  Object.freeze({ name: "secondary", windowDurationMins: 10_080 }),
]);
export {
  createAppServerProbeConnection, PROBE_READ_METHODS,
} from "./probe-connection.mjs";
import { PROBE_DEFAULT_DEADLINE_MS as DEFAULT_DEADLINE_MS }
  from "./probe-connection.mjs";

const validUsedPercent = (v) =>
  Number.isFinite(v) && v >= 0 && v <= 100;
const WINDOW_KEYS = new Set(
  ["usedPercent", "windowDurationMins", "resetsAt"]);
const LIMIT_SET_KEYS = new Set(["limitId", "limitName",
  "primary", "secondary", "credits", "planType",
  "rateLimitReachedType"]);

function parseWindow(raw, windowDurationMins) {
  if (!isPlain(raw)) return null;
  if (Object.keys(raw).some((k) => !WINDOW_KEYS.has(k))) {
    return null; // unknown shape: refuse, never guess
  }
  if (raw.windowDurationMins !== windowDurationMins ||
      !validUsedPercent(raw.usedPercent)) return null;
  if (raw.resetsAt !== undefined && raw.resetsAt !== null &&
      !Number.isFinite(raw.resetsAt)) return null;
  return Object.freeze({
    windowDurationMins,
    usedPercent: raw.usedPercent,
    remainingPercent: 100 - raw.usedPercent,
    resetsAt: raw.resetsAt ?? null,
  });
}

function parseLimitSet(raw) {
  if (!isPlain(raw) ||
      Object.keys(raw).some((k) => !LIMIT_SET_KEYS.has(k))) {
    return null;
  }
  const windows = {};
  for (const { name, windowDurationMins } of
      QUOTA_REQUIRED_WINDOWS) {
    windows[name] = parseWindow(raw[name], windowDurationMins);
    if (windows[name] === null) return null;
  }
  return windows;
}

/**
 * Parse one `account/rateLimits/read` result, fail-closed.
 * Accepted shape: { rateLimits: <limit set>,
 * rateLimitsByLimitId?: { <id>: <limit set> } } where every
 * limit set carries both required windows at their exact
 * durations. When several sets report a window, the most
 * used observation governs, so exhaustion anywhere blocks;
 * any malformed set poisons the whole read. Returns frozen
 * { status: available|exhausted|quota_unknown, windows,
 * remainingPercent, reason }.
 */
export function parseRateLimitsRead(result) {
  const unknown = (reason) => Object.freeze({
    status: "quota_unknown", windows: null,
    remainingPercent: null, reason });
  if (!isPlain(result) ||
      Object.keys(result).some((k) =>
        k !== "rateLimits" && k !== "rateLimitsByLimitId")) {
    return unknown("rate_limits_shape_unknown");
  }
  const sets = [];
  const main = parseLimitSet(result.rateLimits);
  if (main === null) return unknown("rate_limits_incomplete");
  sets.push(main);
  if (result.rateLimitsByLimitId !== undefined) {
    if (!isPlain(result.rateLimitsByLimitId)) {
      return unknown("rate_limits_shape_unknown");
    }
    for (const set of Object.values(result.rateLimitsByLimitId)) {
      const parsed = parseLimitSet(set);
      if (parsed === null) {
        return unknown("rate_limits_incomplete");
      }
      sets.push(parsed);
    }
  }
  const windows = {};
  for (const { name, windowDurationMins } of
      QUOTA_REQUIRED_WINDOWS) {
    const mostUsed = Math.max(
      ...sets.map((s) => s[name].usedPercent));
    windows[name] = Object.freeze({
      windowDurationMins, usedPercent: mostUsed,
      remainingPercent: 100 - mostUsed,
      resetsAt: sets.find(
        (s) => s[name].usedPercent === mostUsed)[name].resetsAt,
    });
  }
  const remainingPercent = Math.min(
    ...QUOTA_REQUIRED_WINDOWS.map(
      ({ name }) => windows[name].remainingPercent));
  const exhausted = QUOTA_REQUIRED_WINDOWS.some(
    ({ name }) => windows[name].usedPercent >= 100);
  return Object.freeze({
    status: exhausted ? "exhausted" : "available",
    windows: Object.freeze(windows),
    remainingPercent,
    reason: exhausted ? "quota_exhausted" : null,
  });
}

/**
 * Probe one account. Never throws for provider/shape/lock
 * problems: every failure is a snapshot whose status refuses
 * claim. Throws only on programmer error (missing ids or
 * connection). Options:
 *   connection        { initialize?, request(method, params,
 *                     {deadlineMs}) } — probe connection or a
 *                     supervisor-connection adapter
 *   homeOwnership     "probe_lock" (default; acquireHomeLock
 *                     required) | "supervisor_connection"
 *   acquireHomeLock   async () => releaseFn | null
 *   expectedIdentityHash  registered hash or null
 *   deadlineMs        overall finite budget (default 15s)
 * Snapshot: { accountId, groupId, canonicalHomeKey, status:
 *   available|exhausted|quota_unknown|login_required|
 *   quarantined, windows, remainingPercent,
 *   providerIdentityHash, identityRedacted, identityVerdict,
 *   probedAtMs, reason }
 */
export async function probeAccountQuota({
  connection, accountId, groupId, canonicalHomeKey,
  expectedIdentityHash = null,
  homeOwnership = "probe_lock", acquireHomeLock = null,
  now = () => Date.now(), deadlineMs = DEFAULT_DEADLINE_MS,
} = {}) {
  if (!connection || typeof connection.request !== "function" ||
      typeof accountId !== "string" || accountId === "" ||
      typeof groupId !== "string" || groupId === "" ||
      typeof canonicalHomeKey !== "string" ||
      canonicalHomeKey === "" ||
      !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    fail("probe_arguments_invalid");
  }
  const startedAtMs = now();
  const snapshot = (over) => Object.freeze({
    accountId, groupId, canonicalHomeKey,
    status: "quota_unknown", windows: null,
    remainingPercent: null, providerIdentityHash: null,
    identityRedacted: null, identityVerdict: "unobservable",
    probedAtMs: now(), reason: null, ...over,
  });
  let release = null;
  if (homeOwnership === "probe_lock") {
    if (typeof acquireHomeLock !== "function") {
      fail("probe_arguments_invalid");
    }
    try {
      release = await acquireHomeLock();
    } catch {
      return snapshot({ reason: "home_lock_failed" });
    }
    if (typeof release !== "function") {
      // Another owner holds the home (active session or a
      // concurrent probe): refuse, never race it.
      return snapshot({ reason: "home_busy" });
    }
  } else if (homeOwnership !== "supervisor_connection") {
    fail("probe_arguments_invalid");
  }
  const remaining = () => deadlineMs - (now() - startedAtMs);
  try {
    if (typeof connection.initialize === "function") {
      await connection.initialize({ deadlineMs: remaining() });
    }
    if (remaining() <= 0) {
      return snapshot({ reason: "probe_deadline_exceeded" });
    }
    const accountResult = await connection.request(
      "account/read", {}, { deadlineMs: remaining() });
    const observed = providerIdentityFromAccountRead(accountResult);
    const verdict = identityVerdict({
      registeredHash: expectedIdentityHash, observed });
    const identityFields = observed.kind === "identity"
      ? { providerIdentityHash: observed.identityHash,
          identityRedacted: observed.identityRedacted }
      : {};
    if (verdict === "login_required") {
      return snapshot({ status: "login_required",
        identityVerdict: verdict, reason: "login_required" });
    }
    if (verdict === "mismatch_quarantine") {
      // Login changed inside the home: quarantine, stop
      // claim, never auto-update the registered identity.
      return snapshot({ status: "quarantined",
        identityVerdict: verdict, ...identityFields,
        reason: "identity_mismatch" });
    }
    if (verdict === "unobservable") {
      return snapshot({ identityVerdict: verdict,
        reason: "identity_unobservable" });
    }
    if (remaining() <= 0) {
      return snapshot({ identityVerdict: verdict,
        ...identityFields, reason: "probe_deadline_exceeded" });
    }
    const limitsResult = await connection.request(
      "account/rateLimits/read", {}, { deadlineMs: remaining() });
    const parsed = parseRateLimitsRead(limitsResult);
    return snapshot({
      status: parsed.status, windows: parsed.windows,
      remainingPercent: parsed.remainingPercent,
      identityVerdict: verdict, ...identityFields,
      reason: parsed.reason,
    });
  } catch (err) {
    return snapshot({
      reason: typeof err?.code === "string"
        ? err.code : "probe_failed",
    });
  } finally {
    try { await release?.(); } catch { /* lock release best-effort */ }
  }
}

/**
 * Claim/final gate over a snapshot, synchronous so the
 * final-frame check can run in the frame-write gate with no
 * await between check and write. `expected` binds the
 * snapshot to this exact account/group/home/identity; any
 * mismatch refuses. Returns { ok: true } or
 * { ok: false, code } — codes: quota_unknown, quota_stale,
 * quota_exhausted, login_required, quarantined,
 * identity_mismatch, snapshot_binding_mismatch.
 */
export function quotaGate(snapshot, { nowMs, accountId,
  groupId, canonicalHomeKey, providerIdentityHash } = {}) {
  const refuse = (code) => Object.freeze({ ok: false, code });
  if (!isPlain(snapshot) || !Number.isFinite(nowMs)) {
    return refuse("quota_unknown");
  }
  if (snapshot.accountId !== accountId ||
      snapshot.groupId !== groupId ||
      snapshot.canonicalHomeKey !== canonicalHomeKey) {
    return refuse("snapshot_binding_mismatch");
  }
  if (snapshot.status === "login_required") {
    return refuse("login_required");
  }
  if (snapshot.status === "quarantined" ||
      snapshot.identityVerdict === "mismatch_quarantine") {
    return refuse("quarantined");
  }
  if (providerIdentityHash !== undefined &&
      providerIdentityHash !== null &&
      snapshot.providerIdentityHash !== providerIdentityHash) {
    return refuse("identity_mismatch");
  }
  if (!Number.isFinite(snapshot.probedAtMs) ||
      snapshot.probedAtMs - nowMs > QUOTA_MAX_FUTURE_SKEW_MS) {
    return refuse("quota_unknown");
  }
  if (nowMs - snapshot.probedAtMs > QUOTA_MAX_AGE_MS) {
    return refuse("quota_stale");
  }
  if (snapshot.status === "exhausted") {
    return refuse("quota_exhausted");
  }
  if (snapshot.status !== "available" ||
      !isPlain(snapshot.windows) ||
      QUOTA_REQUIRED_WINDOWS.some(({ name, windowDurationMins }) =>
        !isPlain(snapshot.windows[name]) ||
        snapshot.windows[name].windowDurationMins !==
          windowDurationMins ||
        !validUsedPercent(snapshot.windows[name].usedPercent) ||
        snapshot.windows[name].usedPercent >= 100)) {
    return refuse("quota_unknown");
  }
  return Object.freeze({ ok: true });
}

/** Boolean form for the synchronous final frame-write gate. */
export const quotaFrameGate = (snapshot, expected) =>
  quotaGate(snapshot, expected).ok;
