// Kanso Pool Account client (ADR-0021).
//
// Pool is a separate local service that owns quota/profile/lease state.
// This client only talks to it over loopback HTTP; it never sees
// provider credentials, auth.json, CODEX_HOME, email or account IDs,
// and it never logs the Pool token, the lease token, or raw provider
// bodies. Errors are bounded codes only.
//
// Wake-only boundary: nothing here claims or ACKs on KANSO Relay.

import { randomUUID } from 'node:crypto';

export class PoolError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'PoolError';
    this.code = code;
  }
}

export const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;
export const ALLOWED_PROFILE_NUMBERS = new Set([1, 5, 8, 9, 10, 11]);

// Failure codes Pool accepts on POST /leases/:id/fail (failureCode).
// Anything outside this set is mapped to an allowed code so raw
// provider text can never leak through a fail report.
export const BOUNDED_FAIL_CODES = new Set([
  'quota_exhausted',
  'auth_failed',
  'provider_unavailable',
  'rate_limit_probe_failed',
  'terminal_launch_failed',
  'terminal_exited_early',
]);

const FAIL_CODE_ALIASES = new Map([
  ['auth_required', 'auth_failed'],
  ['adapter_error', 'provider_unavailable'],
  ['pool_unreachable', 'provider_unavailable'],
  ['pool_http_error', 'provider_unavailable'],
]);

export function boundedFailCode(code) {
  if (BOUNDED_FAIL_CODES.has(code)) return code;
  return FAIL_CODE_ALIASES.get(code) ?? 'provider_unavailable';
}

// Outcomes Pool accepts on POST /leases/:id/release (outcome).
export const BOUNDED_RELEASE_OUTCOMES = new Set([
  'completed',
  'operator_stopped',
  'adapter_shutdown',
  'launch_failed',
]);

const RELEASE_OUTCOME_ALIASES = new Map([
  ['terminal_launch_failed', 'launch_failed'],
  ['adapter_error', 'completed'],
  ['terminal_exited', 'completed'],
]);

export function boundedReleaseOutcome(outcome) {
  if (BOUNDED_RELEASE_OUTCOMES.has(outcome)) return outcome;
  return RELEASE_OUTCOME_ALIASES.get(outcome) ?? 'completed';
}

// Only these Pool error.code values are ever read from an error body;
// everything else in the body is discarded unread.
const ALLOWLISTED_ERROR_CODES = new Map([
  ['NO_ELIGIBLE_PROFILE', 'no_eligible_profile'],
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/**
 * Validate a Pool profile/launcher pair fail-closed.
 * profile must match ^tk[1-9][0-9]*$, launcherProfile must be a
 * positive integer equal to the numeric part of profile and one of
 * the Pool-authorized launcher homes.
 * Returns the validated integer N. Throws PoolError otherwise.
 */
export function validateProfilePair(profile, launcherProfile) {
  if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) {
    throw new PoolError('invalid_profile', 'Pool profile failed validation');
  }
  if (
    typeof launcherProfile !== 'number' ||
    !Number.isInteger(launcherProfile) ||
    launcherProfile <= 0
  ) {
    throw new PoolError(
      'invalid_launcher_profile',
      'Pool launcherProfile is not a positive integer',
    );
  }
  const numeric = Number(profile.slice(2));
  if (numeric !== launcherProfile) {
    throw new PoolError(
      'profile_launcher_mismatch',
      'Pool profile and launcherProfile do not match',
    );
  }
  if (!ALLOWED_PROFILE_NUMBERS.has(numeric)) {
    throw new PoolError(
      'profile_not_allowed',
      'Pool profile is not authorized for this launcher',
    );
  }
  return launcherProfile;
}

function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj != null && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function boundedString(value, max = 200) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > max) return null;
  return trimmed;
}

function boundedLeasePhase(value) {
  return typeof value === 'string' && (value === 'reserved' || value === 'active')
    ? value
    : null;
}

/**
 * @param {object} deps
 * @param {string} deps.baseUrl loopback Pool URL, no trailing slash
 * @param {string} deps.token Pool API token (never logged)
 * @param {typeof fetch} [deps.fetchImpl] injectable for tests
 * @param {number} [deps.timeoutMs]
 * @param {() => string} [deps.uuid] UUID generator for requestId
 */
export function createPoolClient({
  baseUrl,
  token,
  fetchImpl = fetch,
  timeoutMs = 10_000,
  uuid = randomUUID,
} = {}) {
  if (!baseUrl) throw new PoolError('pool_not_configured', 'Pool URL missing');
  if (!token) throw new PoolError('pool_not_configured', 'Pool token missing');
  const root = String(baseUrl).replace(/\/+$/, '');

  // Every Pool mutation carries a fresh UUID requestId. A caller may
  // inject one for idempotency; anything non-UUID is replaced.
  function requestId(value) {
    return isUuid(value) ? value : uuid();
  }

  async function request(method, path, body) {
    let response;
    try {
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Connection refused / timeout / DNS: bounded code, no detail
      // that could carry the token or a provider body.
      throw new PoolError('pool_unreachable', 'Kanso Pool is unreachable');
    }
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      // Read only an allowlisted error.code (e.g. HTTP 409
      // NO_ELIGIBLE_PROFILE); never surface any other body content.
      const rawCode = parsed?.error?.code;
      const allowlisted =
        typeof rawCode === 'string'
          ? ALLOWLISTED_ERROR_CODES.get(rawCode)
          : undefined;
      const code =
        allowlisted ??
        (response.status === 401 || response.status === 403
          ? 'pool_auth_failed'
          : response.status === 404
            ? 'pool_not_found'
            : response.status === 409
              ? 'pool_conflict'
              : 'pool_http_error');
      throw new PoolError(code, `Kanso Pool request failed (${response.status})`);
    }
    return parsed ?? {};
  }

  return {
    /** GET /api/v1/health -> { ok, schemaVersion } (bounded fields). */
    async health() {
      const body = await request('GET', '/api/v1/health');
      const schemaVersion = pick(body, 'schemaVersion', 'schema_version');
      return {
        ok: body.ok === true || body.status === 'ok',
        schemaVersion:
          typeof schemaVersion === 'number' ? schemaVersion : null,
      };
    },

    /**
     * POST /api/v1/leases/acquire.
     * Returns { leaseId, leaseToken, profile, launcherProfile,
     * renewAfterSeconds, expiresAt } with the profile pair validated.
     * leaseToken is a secret: keep in memory only, never persist/log.
     */
    async acquire({ consumerId, requestId: givenRequestId, purpose, excludeProfiles, ttlSeconds }) {
      const body = await request('POST', '/api/v1/leases/acquire', {
        consumerId,
        requestId: requestId(givenRequestId),
        purpose,
        excludeProfiles: Array.isArray(excludeProfiles) ? excludeProfiles : [],
        ttlSeconds,
      });
      const lease = body.lease ?? body;
      const profile = pick(lease, 'profile', 'profileId');
      const launcherProfile = pick(lease, 'launcherProfile', 'launcher_profile');
      const n = validateProfilePair(profile, launcherProfile);
      const leaseId = boundedString(pick(lease, 'leaseId', 'id'));
      const leaseToken = boundedString(pick(lease, 'leaseToken', 'token'), 512);
      if (!leaseId || !leaseToken) {
        throw new PoolError('invalid_lease', 'Pool lease response is incomplete');
      }
      const renewAfterSeconds = pick(lease, 'renewAfterSeconds', 'renew_after_seconds');
      const expiresAt = pick(lease, 'expiresAt', 'expires_at');
      return {
        leaseId,
        leaseToken,
        profile,
        launcherProfile: n,
        renewAfterSeconds:
          typeof renewAfterSeconds === 'number' && renewAfterSeconds > 0
            ? renewAfterSeconds
            : Math.max(15, Math.floor(ttlSeconds / 2)),
        expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
      };
    },

    /** POST /api/v1/leases/:id/activate with a bounded terminalRef. */
    async activate({ leaseId, leaseToken, terminalRef, requestId: given }) {
      const ref = boundedString(terminalRef);
      if (!ref) throw new PoolError('invalid_terminal_ref', 'terminalRef invalid');
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/activate`, {
        requestId: requestId(given),
        leaseToken,
        terminalRef: ref,
      });
      return { ok: true };
    },

    /** POST /api/v1/leases/:id/renew -> { renewAfterSeconds, expiresAt } */
    async renew({ leaseId, leaseToken, ttlSeconds, requestId: given }) {
      const body = await request(
        'POST',
        `/api/v1/leases/${encodeURIComponent(leaseId)}/renew`,
        { requestId: requestId(given), leaseToken, ttlSeconds },
      );
      const lease = body.lease ?? body;
      const renewAfterSeconds = pick(lease, 'renewAfterSeconds', 'renew_after_seconds');
      const expiresAt = pick(lease, 'expiresAt', 'expires_at');
      // Pool may report the leased profile became unusable after an
      // authenticated refresh/inspection. Surface only the bounded
      // code, never a raw provider body.
      const status = pick(lease, 'status', 'state');
      if (status === 'quota_exhausted' || status === 'auth_required') {
        throw new PoolError(status, `Leased profile is ${status}`);
      }
      return {
        renewAfterSeconds:
          typeof renewAfterSeconds === 'number' && renewAfterSeconds > 0
            ? renewAfterSeconds
            : null,
        expiresAt: typeof expiresAt === 'string' ? expiresAt : null,
      };
    },

    /** POST /api/v1/leases/:id/release with a bounded outcome. */
    async release({ leaseId, leaseToken, outcome, reason, requestId: given }) {
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/release`, {
        requestId: requestId(given),
        leaseToken,
        outcome: boundedReleaseOutcome(outcome ?? reason),
      });
      return { ok: true };
    },

    /** POST /api/v1/leases/:id/fail with a bounded failureCode only. */
    async fail({ leaseId, leaseToken, failureCode, code, requestId: given }) {
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/fail`, {
        requestId: requestId(given),
        leaseToken,
        failureCode: boundedFailCode(failureCode ?? code),
      });
      return { ok: true };
    },

    /**
     * POST /api/v1/refresh: ask Pool to refresh profile quota/auth
     * state from the provider. Response body is discarded; callers
     * inspect a single profile via profile() afterwards.
     */
    async refresh() {
      await request('POST', '/api/v1/refresh', {});
      return { ok: true };
    },

    /**
     * GET /api/v1/profiles/:profile -> { profile, status, leaseId,
     * leasePhase }. A profile leased by this adapter is publicly
     * `in_use`, so only a bounded UUID lease identity and its bounded
     * reserved/active phase are surfaced alongside the status. No
     * provider body, email or account ID is returned.
     */
    async profile(profile) {
      if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) {
        throw new PoolError('invalid_profile', 'Pool profile failed validation');
      }
      const body = await request(
        'GET',
        `/api/v1/profiles/${encodeURIComponent(profile)}`,
      );
      const record = body.profile && typeof body.profile === 'object' ? body.profile : body;
      const status = pick(record, 'status', 'state');
      const lease = record.lease && typeof record.lease === 'object'
        ? record.lease
        : null;
      const leaseId = pick(lease, 'leaseId', 'lease_id', 'id') ??
        pick(record, 'leaseId', 'lease_id');
      const leasePhase = pick(lease, 'phase', 'leasePhase', 'lease_phase') ??
        pick(record, 'leasePhase', 'lease_phase', 'phase');
      return {
        profile,
        status:
          typeof status === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(status)
            ? status
            : null,
        leaseId: isUuid(leaseId) ? leaseId : null,
        leasePhase: boundedLeasePhase(leasePhase),
      };
    },
  };
}
