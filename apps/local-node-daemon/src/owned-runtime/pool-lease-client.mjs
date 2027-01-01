// Real Kanso Pool lease client (PR #133, slice A),
// normalized to the Pool API orca-wake speaks (ADR-0021):
// POST /api/v1/leases/acquire {consumerId,requestId,purpose,
// excludeProfiles,ttlSeconds} -> {lease:{leaseId,leaseToken,
// profile:"tkN",launcherProfile:N,renewAfterSeconds,
// expiresAt}}; activate/renew/release/fail on
// /api/v1/leases/:id/* with leaseToken; POST /api/v1/refresh;
// GET /api/v1/profiles/:profile -> {profile,status,leaseId,
// leasePhase}. Pool chooses the pair; it never echoes a
// daemon binding/epoch, has no quiesce endpoint and no
// quota-percent field today. This client returns only Pool
// facts: identity fields Pool sent are checked against the
// requested lease/profile and never synthesized from the
// request; quota is profile status (percent passed through
// only when Pool sent one, additional, never synthesized).
// leaseToken is memory-only, never logged/persisted. Errors
// are bounded codes; only NO_ELIGIBLE_PROFILE is read from an
// error body, everything else discarded unread.
import { randomUUID } from "node:crypto";
import { resolveCredentialRef } from "../launcher/credential-ref.mjs";

const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

function fail(code) { const e = new Error(code); e.code = code; throw e; }

const RELEASE_OUTCOMES = new Set([
  "completed", "operator_stopped", "adapter_shutdown",
  "launch_failed",
]);
const RELEASE_ALIASES = new Map([
  ["closed", "completed"],
  ["retire", "operator_stopped"],
  ["failed", "launch_failed"],
  ["lease_renewal_failed", "completed"],
  ["terminal_launch_failed", "launch_failed"],
  ["terminal_exited", "completed"],
]);
export function boundedPoolReleaseOutcome(outcome) {
  if (RELEASE_OUTCOMES.has(outcome)) return outcome;
  return RELEASE_ALIASES.get(outcome) ?? "completed";
}

const FAIL_CODES = new Set([
  "quota_exhausted", "auth_failed", "provider_unavailable",
  "rate_limit_probe_failed", "terminal_launch_failed",
  "terminal_exited_early",
]);
const FAIL_ALIASES = new Map([
  ["auth_required", "auth_failed"],
  ["pool_unreachable", "provider_unavailable"],
  ["pool_http_error", "provider_unavailable"],
]);
export function boundedPoolFailCode(code) {
  if (FAIL_CODES.has(code)) return code;
  return FAIL_ALIASES.get(code) ?? "provider_unavailable";
}

function boundedString(value, max = 200) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > max ? null : trimmed;
}

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj != null && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

/** Quota percent exactly as Pool sent it, or null when absent. */
function quotaOf(lease) {
  const percent = pick(lease, "quotaRemainingPercent") ??
    (isPlain(lease?.quota)
      ? pick(lease.quota, "remainingPercent", "remaining_percent")
      : undefined);
  const observedAtMs = pick(lease, "quotaObservedAtMs") ??
    (isPlain(lease?.quota)
      ? pick(lease.quota, "observedAtMs", "observed_at_ms")
      : undefined);
  return {
    quotaRemainingPercent: percent === undefined ? null : percent,
    quotaObservedAtMs:
      typeof observedAtMs === "number" ? observedAtMs : null,
  };
}

const PROFILE_STATUSES = new Set(
  ["available", "quota_exhausted", "auth_required"]);
/** Bounded profile status Pool sent on a lease, or null. */
function statusOf(lease) {
  const status = pick(lease, "status", "state");
  return PROFILE_STATUSES.has(status) ? status : null;
}

function expiryOf(lease, ttlSeconds, nowMs) {
  const raw = pick(lease, "expiresAt", "expires_at");
  const parsed = typeof raw === "string" ? Date.parse(raw)
    : typeof raw === "number" ? raw : NaN;
  // Absent/unparseable expiry: the lease was granted for the
  // requested TTL, so receipt+TTL is the conservative bound
  // (same fallback as the orca session supervisor).
  return Number.isFinite(parsed) ? parsed : nowMs + ttlSeconds * 1000;
}

function renewAfterOf(lease, ttlSeconds) {
  const raw = pick(lease, "renewAfterSeconds", "renew_after_seconds");
  return typeof raw === "number" && raw > 0
    ? raw : Math.max(15, Math.floor(ttlSeconds / 2));
}

/**
 * Pool lease client for LeaseOwnership. Config is the
 * validated ownedRuntime.pool ({endpoint, credentialRef,
 * timeoutMs}); consumerId/purpose/ttlSeconds are read when a
 * future config schema admits them and otherwise default to
 * bounded daemon values. No Pool configured or no credential:
 * every wire call refuses pool_not_configured before any
 * request is sent (a definitive, no-ownership failure).
 * `now`/`uuid` are test seams.
 */
export function createPoolLeaseClient({
  cfg, fetchImpl = fetch, env = process.env,
  resolveCredential = null, now = () => Date.now(),
  uuid = randomUUID,
}) {
  const pool = cfg.ownedRuntime.pool;
  const ttlSeconds = Number.isInteger(pool?.ttlSeconds) &&
    pool.ttlSeconds >= 30 && pool.ttlSeconds <= 3600
    ? pool.ttlSeconds : 120;
  const consumerId = boundedString(pool?.consumerId, 128) ??
    "kanso-local-node-daemon";
  const purpose = boundedString(pool?.purpose, 64) ?? "owned-runtime";
  const requestId = (given) =>
    typeof given === "string" && UUID_PATTERN.test(given)
      ? given : uuid();

  async function call(path, body, method = "POST") {
    if (!pool) fail("pool_not_configured");
    const resolve = resolveCredential ??
      ((ref) => resolveCredentialRef(ref, { env }));
    let token;
    try { token = resolve(pool.credentialRef); }
    catch { fail("pool_not_configured"); }
    if (!isNonEmptyString(token)) fail("pool_not_configured");
    let res;
    try {
      res = await fetchImpl(
        `${String(pool.endpoint).replace(/\/+$/, "")}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: body === undefined ? undefined
            : JSON.stringify(body),
          signal: AbortSignal.timeout(pool.timeoutMs ?? 10000),
        });
    } catch {
      // Timeout / connection loss: the request may still have
      // landed, so ownership is ambiguous, never "no lease".
      fail("pool_unreachable");
    } finally { token = null; }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      if (data?.error?.code === "NO_ELIGIBLE_PROFILE") {
        fail("no_eligible_profile");
      }
      fail(res.status === 401 || res.status === 403
        ? "pool_auth_failed"
        : res.status === 404 ? "pool_not_found"
        : res.status === 409 ? "pool_conflict"
        : "pool_http_error");
    }
    if (!isPlain(data)) fail("pool_response_invalid");
    return data;
  }

  const leaseOf = (body) => (isPlain(body.lease) ? body.lease : body);

  // Identity Pool actually sent must name this exact lease/
  // profile; absent fields stay absent (never synthesized
  // from the request as proof). Exhausted/auth status on any
  // lease response is a refusal, not a usable right.
  function checkIdentity(body, args, { allowBlockedStatus = false } = {}) {
    const lease = leaseOf(body);
    const leaseId = boundedString(pick(lease, "leaseId", "id"));
    const profile = boundedString(
      pick(lease, "profile", "profileId"), 64);
    if (leaseId !== null && args.leaseId != null &&
        leaseId !== args.leaseId) fail("lease_id_mismatch");
    if (profile !== null && args.profile != null &&
        profile !== args.profile) fail("profile_mismatch");
    const status = statusOf(lease);
    if (!allowBlockedStatus && (status === "quota_exhausted" ||
        status === "auth_required")) fail(status);
    return { lease, leaseId, profile, status };
  }

  return Object.freeze({
    /**
     * Acquire: Pool selects the profile. The daemon binding
     * (agent/account/home) is never sent to Pool. The receipt
     * is returned even when the profile pair is malformed, so
     * LeaseOwnership can settle the exact lease instead of
     * discarding it (finding 5); profile/launcher validation
     * is LeaseOwnership's gate before any launch.
     */
    async acquire(args = {}) {
      const body = await call("/api/v1/leases/acquire", {
        consumerId,
        requestId: requestId(args.requestId),
        purpose,
        excludeProfiles: Array.isArray(args.excludeProfiles)
          ? args.excludeProfiles.filter(
            (p) => typeof p === "string" && PROFILE_PATTERN.test(p))
          : [],
        ttlSeconds,
      });
      const lease = leaseOf(body);
      return {
        ok: true,
        leaseId: boundedString(pick(lease, "leaseId", "id")),
        token: boundedString(pick(lease, "leaseToken", "token"), 512),
        profile: boundedString(pick(lease, "profile", "profileId"), 64),
        launcherProfile:
          pick(lease, "launcherProfile", "launcher_profile") ?? null,
        expiresAtMs: expiryOf(lease, ttlSeconds, now()),
        renewAfterSeconds: renewAfterOf(lease, ttlSeconds),
        profileStatus: statusOf(lease),
        ...quotaOf(lease),
      };
    },

    /**
     * Activate against a bounded terminalRef naming this
     * daemon-owned session. Pool knows no registration or
     * generations; those stay daemon/Relay facts.
     */
    async activate(args = {}) {
      const ref = boundedString(args.terminalRef) ??
        boundedString(`owned-runtime:${args.launchId ?? ""}`) ??
        boundedString(`owned-runtime:${args.registrationId ?? ""}`);
      if (!ref || ref === "owned-runtime:") {
        fail("pool_terminal_ref_invalid");
      }
      const body = await call(
        `/api/v1/leases/${encodeURIComponent(args.leaseId)}/activate`,
        { requestId: requestId(args.requestId),
          leaseToken: args.token, terminalRef: ref });
      const id = checkIdentity(body, args);
      const quota = quotaOf(id.lease);
      return {
        ok: true, leaseId: id.leaseId, profile: id.profile,
        profileStatus: id.status,
        // Activate is not a quota observation point: only
        // surface quota when Pool actually sent it.
        ...(quota.quotaRemainingPercent !== null ? quota : {}),
      };
    },

    async renew(args = {}) {
      const body = await call(
        `/api/v1/leases/${encodeURIComponent(args.leaseId)}/renew`,
        { requestId: requestId(args.requestId),
          leaseToken: args.token, ttlSeconds });
      const id = checkIdentity(body, args);
      const lease = id.lease;
      return {
        ok: true,
        leaseId: id.leaseId, profile: id.profile,
        launcherProfile:
          pick(lease, "launcherProfile", "launcher_profile") ?? null,
        expiresAtMs: expiryOf(lease, ttlSeconds, now()),
        renewAfterSeconds: renewAfterOf(lease, ttlSeconds),
        profileStatus: id.status,
        ...quotaOf(lease),
      };
    },

    /**
     * Local quiesce only: Pool has no quiesce endpoint, so
     * this never touches the wire. LeaseOwnership performs
     * the real local quiesce (claims stopped, renewal settled)
     * before release; this stub keeps the client surface
     * honest for any other caller.
     */
    async quiesce(args = {}) {
      return { ok: true, quiesced: true, local: true,
        leaseId: args.leaseId ?? null };
    },

    async release(args = {}) {
      const body = await call(
        `/api/v1/leases/${encodeURIComponent(args.leaseId)}/release`,
        { requestId: requestId(args.requestId),
          leaseToken: args.token,
          outcome: boundedPoolReleaseOutcome(args.outcome) });
      // A 200 on this lease's release endpoint is the receipt
      // when Pool sends no identity; a sent identity naming
      // another lease/profile is a mismatch, never success.
      const id = checkIdentity(body, args,
        { allowBlockedStatus: true });
      return { ok: true, leaseId: id.leaseId ?? args.leaseId,
        profile: id.profile };
    },

    async fail(args = {}) {
      const body = await call(
        `/api/v1/leases/${encodeURIComponent(args.leaseId)}/fail`,
        { requestId: requestId(args.requestId),
          leaseToken: args.token,
          failureCode: boundedPoolFailCode(
            args.failureCode ?? args.code) });
      const id = checkIdentity(body, args,
        { allowBlockedStatus: true });
      return { ok: true, leaseId: id.leaseId ?? args.leaseId,
        profile: id.profile };
    },

    /**
     * POST /api/v1/refresh: ask Pool to refresh profile
     * quota/auth state from the provider. Response body is
     * discarded; callers inspect the leased profile after.
     */
    async refresh() {
      await call("/api/v1/refresh", {});
      return { ok: true };
    },

    // GET profile: with a leaseId expected, available only
    // for that exact lease in reserved/active phase (bare
    // available/other lease/no phase = unknown). Without an
    // expected lease, available only when no lease is named.
    // quota_exhausted/auth_required pass through as blockers.
    async profile(profile, { leaseId = null } = {}) {
      if (typeof profile !== "string" ||
          !PROFILE_PATTERN.test(profile)) {
        fail("invalid_profile");
      }
      const body = await call(
        `/api/v1/profiles/${encodeURIComponent(profile)}`,
        undefined, "GET");
      const record = isPlain(body.profile) ? body.profile : body;
      const rawStatus = pick(record, "status", "state");
      const recordProfile = boundedString(
        pick(record, "profile", "profileId"), 64);
      const lease = isPlain(record.lease) ? record.lease : null;
      const recordLeaseId = boundedString(
        pick(lease, "leaseId", "lease_id", "id") ??
        pick(record, "leaseId", "lease_id"));
      const leasePhase = pick(lease, "phase", "leasePhase",
        "lease_phase") ?? pick(record, "leasePhase",
        "lease_phase", "phase");
      let status;
      const exactLease = leaseId !== null &&
        recordLeaseId === leaseId &&
        (leasePhase === "reserved" || leasePhase === "active");
      if (recordProfile !== null && recordProfile !== profile) {
        status = "unknown";
      } else if (rawStatus === "quota_exhausted" ||
          rawStatus === "auth_required") {
        status = rawStatus;
      } else if (leaseId !== null) {
        // Inspecting a leased profile: only this exact lease
        // in reserved/active phase proves available. A bare
        // "available" (free, another lease, or no phase) does
        // not prove our lease holds the profile.
        status = exactLease &&
          (rawStatus === "in_use" || rawStatus === "available")
          ? "available" : "unknown";
      } else {
        status = rawStatus === "available" &&
          recordLeaseId === null ? "available" : "unknown";
      }
      return { ok: true, profile, status,
        leaseId: recordLeaseId,
        leasePhase: leasePhase === "reserved" ||
          leasePhase === "active" ? leasePhase : null,
        ...quotaOf(record) };
    },
  });
}
