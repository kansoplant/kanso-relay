// Actual Pool profile source facts (PR #133 review round 3,
// findings 1-2; limit-set schema corrected in the next
// review round, finding 1). A GET /api/v1/profiles/:profile
// record carries provider-probe facts beside Pool-local
// lease facts: { profile, status, leaseId, leasePhase,
// stale, lastProbeAt, rateLimits: [ { primary:
// { windowDurationMins:300, usedPercent }, secondary:
// { windowDurationMins:10080, usedPercent } }, ... ] } —
// rateLimits is an ARRAY of limit sets, each set naming its
// primary/secondary windows with the provider's
// windowDurationMins field. No other rateLimits shape is
// supported: an object or flat window list is not Pool's
// schema and never admits quota. The two fact families
// have different freshness: lease/profile identity is
// Pool-local state at fetch time, while quota is only as
// fresh as the last
// provider probe — a successful refresh/GET response never
// proves the probe refreshed. Parsing here is fail-closed:
// absent/malformed source fields stay absent (never
// synthesized from the request or fetch time), and each
// consumer checks the validity it actually needs:
//   - quota validity (claim + final gate): stale === false,
//     a present probe time neither future-dated beyond
//     bounded skew nor older than the maximum observation
//     validity, and both required rate-limit windows
//     present, well-formed and not exhausted.
//   - factual lease validity (restart recovery): the
//     observed profile/status/lease facts are exact and
//     well-formed and the record is not marked stale; a
//     present probe time must not be future/ancient either.
//     Missing probe/window facts block quota, not the
//     factual absence of a lease Pool no longer names.

const isPlain = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Bounded clock skew tolerated on Pool probe timestamps. */
export const POOL_PROBE_MAX_FUTURE_SKEW_MS = 5_000;
/** A probe older than this can never admit quota again. */
export const POOL_PROBE_MAX_AGE_MS = 600_000;
/** Required provider rate-limit windows (windowDurationMins). */
export const POOL_REQUIRED_WINDOWS = Object.freeze([
  Object.freeze({ name: "primary", windowDurationMins: 300 }),
  Object.freeze({ name: "secondary", windowDurationMins: 10_080 }),
]);
const RAW_STATUSES = new Set(
  ["available", "in_use", "quota_exhausted", "auth_required"]);
const LIVE_PHASES = new Set(["reserved", "active"]);

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj != null && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}
const has = (obj, ...keys) =>
  obj != null && keys.some((k) => obj[k] !== undefined);

function boundedString(value, max = 200) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > max ? null : trimmed;
}

function probeMsOf(record) {
  const raw = pick(record, "lastProbeAt", "last_probe_at");
  if (raw === undefined || raw === null) {
    return { lastProbeAtMs: null, probeMalformed: false };
  }
  const parsed = typeof raw === "number" ? raw
    : typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed)
    ? { lastProbeAtMs: parsed, probeMalformed: false }
    : { lastProbeAtMs: null, probeMalformed: true };
}

const validUsedPercent = (v) =>
  Number.isFinite(v) && v >= 0 && v <= 100;

/**
 * Normalized required windows from Pool's limit-set array,
 * or null per required window not observed. Selection scans
 * every limit set and matches a window only by its exact
 * name AND observed windowDurationMins (primary 300,
 * secondary 10080): a window is never renamed by position,
 * a missing duration is never defaulted to the expected
 * one, and a wrong/contradictory duration (e.g. 60, or
 * primary/secondary durations swapped) simply is not the
 * required window — with no exact match anywhere the
 * required window stays null and quota is unknown. When
 * several sets report the same required window, the most
 * used observation governs, so exhaustion in any set
 * blocks; a matching-duration window whose usedPercent is
 * malformed poisons that required window instead of being
 * skipped for a healthier duplicate. Anything that is not
 * an array of limit sets (the old invented object/flat
 * shapes included) observes no required window at all.
 */
export function normalizeRateLimits(raw) {
  const byName = {};
  const sets = Array.isArray(raw) ? raw : [];
  for (const { name, windowDurationMins } of
      POOL_REQUIRED_WINDOWS) {
    let mostUsed = null;
    let malformed = false;
    for (const set of sets) {
      if (!isPlain(set)) continue;
      const window = set[name];
      if (!isPlain(window) ||
          window.windowDurationMins !== windowDurationMins) {
        continue;
      }
      if (!validUsedPercent(window.usedPercent)) {
        malformed = true;
      } else if (mostUsed === null ||
          window.usedPercent > mostUsed) {
        mostUsed = window.usedPercent;
      }
    }
    byName[name] = !malformed && mostUsed !== null
      ? Object.freeze({ windowDurationMins,
          usedPercent: mostUsed,
          remainingPercent: 100 - mostUsed })
      : null;
  }
  return Object.freeze(byName);
}

/**
 * Both required windows present, well-formed, and carrying
 * exactly their required observed duration. The gate
 * re-checks the duration on the normalized record too, so a
 * window stamped with any other duration never admits.
 */
export const rateLimitsComplete = (limits) =>
  isPlain(limits) &&
  POOL_REQUIRED_WINDOWS.every(({ name, windowDurationMins }) =>
    isPlain(limits[name]) &&
    limits[name].windowDurationMins === windowDurationMins &&
    validUsedPercent(limits[name].usedPercent));

/** Either required window fully used. */
export const rateLimitsExhausted = (limits) =>
  rateLimitsComplete(limits) &&
  POOL_REQUIRED_WINDOWS.some(({ name }) =>
    limits[name].usedPercent >= 100);

/** Min remaining percent across required windows, or null. */
export function rateLimitsRemainingPercent(limits) {
  if (!rateLimitsComplete(limits)) return null;
  return Math.min(...POOL_REQUIRED_WINDOWS.map(
    ({ name }) => 100 - limits[name].usedPercent));
}

/**
 * Parse one raw profile record into bounded facts. Nothing
 * is defaulted: observedProfile is exactly what Pool sent
 * (null when absent/malformed), stale is true/false/null
 * (null = absent or non-boolean, with staleMalformed set
 * for the latter), leaseIdPresent distinguishes an explicit
 * no-lease record from a record that never named a lease.
 */
export function parsePoolProfileRecord(record) {
  const lease = isPlain(record?.lease) ? record.lease : null;
  const rawStatus = pick(record, "status", "state");
  const leaseIdRaw = pick(lease, "leaseId", "lease_id", "id") ??
    pick(record, "leaseId", "lease_id");
  const leasePhaseRaw = pick(lease, "phase", "leasePhase",
    "lease_phase") ?? pick(record, "leasePhase",
    "lease_phase", "phase");
  const staleRaw = pick(record, "stale");
  const { lastProbeAtMs, probeMalformed } = probeMsOf(record);
  return Object.freeze({
    observedProfile: boundedString(
      pick(record, "profile", "profileId"), 64),
    rawStatus: RAW_STATUSES.has(rawStatus) ? rawStatus : null,
    leaseId: boundedString(leaseIdRaw),
    leaseIdPresent: has(lease, "leaseId", "lease_id", "id") ||
      has(record, "leaseId", "lease_id"),
    leaseIdMalformed: leaseIdRaw !== undefined &&
      leaseIdRaw !== null && boundedString(leaseIdRaw) === null,
    leasePhase: LIVE_PHASES.has(leasePhaseRaw)
      ? leasePhaseRaw : null,
    leasePhasePresent: leasePhaseRaw !== undefined &&
      leasePhaseRaw !== null,
    stale: typeof staleRaw === "boolean" ? staleRaw : null,
    staleMalformed: staleRaw !== undefined &&
      typeof staleRaw !== "boolean",
    lastProbeAtMs,
    probeMalformed,
    rateLimits: normalizeRateLimits(record?.rateLimits),
  });
}

/**
 * Quota blocker from source facts alone, or null when the
 * probe is fresh and both windows admit. Exhaustion is
 * reported by name; every other source defect is
 * quota_unknown, except a probe too old to admit, which is
 * quota_stale. Fetch time is never consulted.
 */
export function profileQuotaProblem(facts, nowMs) {
  if (!facts || facts.probeMalformed ||
      !Number.isFinite(facts.lastProbeAtMs) ||
      facts.lastProbeAtMs - nowMs >
        POOL_PROBE_MAX_FUTURE_SKEW_MS ||
      facts.stale === null) {
    return "quota_unknown";
  }
  if (facts.stale === true ||
      nowMs - facts.lastProbeAtMs > POOL_PROBE_MAX_AGE_MS) {
    return "quota_stale";
  }
  if (!rateLimitsComplete(facts.rateLimits)) {
    return "quota_unknown";
  }
  if (rateLimitsExhausted(facts.rateLimits)) {
    return "quota_exhausted";
  }
  return null;
}

/**
 * Factual lease-observation validity for recovery: exact
 * observed profile, known status, well-formed lease facts
 * with a consistent phase, not marked stale, and no
 * future/ancient probe time when one was sent. This proves
 * what Pool currently names; it does not prove quota.
 */
export function profileLeaseObservationValid(
  facts, requestedProfile, nowMs) {
  if (!facts || facts.observedProfile !== requestedProfile ||
      facts.rawStatus === null || facts.stale === true ||
      facts.staleMalformed || facts.probeMalformed ||
      !facts.leaseIdPresent || facts.leaseIdMalformed) {
    return false;
  }
  if (Number.isFinite(facts.lastProbeAtMs) &&
      (facts.lastProbeAtMs - nowMs >
          POOL_PROBE_MAX_FUTURE_SKEW_MS ||
        nowMs - facts.lastProbeAtMs > POOL_PROBE_MAX_AGE_MS)) {
    return false;
  }
  return facts.leaseId === null
    ? !facts.leasePhasePresent
    : facts.leasePhase !== null;
}
