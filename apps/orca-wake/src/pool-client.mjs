// Kanso Pool Account client (ADR-0021).
//
// Pool is a separate local service that owns quota/profile/lease state.
// This client only talks to it over loopback HTTP; it never sees
// provider credentials, auth.json, CODEX_HOME, email or account IDs,
// and it never logs the Pool token, the lease token, or raw provider
// bodies. Errors are bounded codes only.
//
// Wake-only boundary: nothing here claims or ACKs on KANSO Relay.

export class PoolError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'PoolError';
    this.code = code;
  }
}

export const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;

// Bounded failure codes the adapter may report back to Pool / logs.
// Anything outside this set is collapsed to 'adapter_error' so raw
// provider text can never leak through a fail reason.
export const BOUNDED_FAIL_CODES = new Set([
  'terminal_launch_failed',
  'quota_exhausted',
  'auth_required',
  'adapter_shutdown',
  'adapter_error',
]);

export function boundedFailCode(code) {
  return BOUNDED_FAIL_CODES.has(code) ? code : 'adapter_error';
}

/**
 * Validate a Pool profile/launcher pair fail-closed.
 * profile must match ^tk[1-9][0-9]*$, launcherProfile must be a
 * positive integer equal to the numeric part of profile.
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

/**
 * @param {object} deps
 * @param {string} deps.baseUrl loopback Pool URL, no trailing slash
 * @param {string} deps.token Pool API token (never logged)
 * @param {typeof fetch} [deps.fetchImpl] injectable for tests
 * @param {number} [deps.timeoutMs]
 */
export function createPoolClient({
  baseUrl,
  token,
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  if (!baseUrl) throw new PoolError('pool_not_configured', 'Pool URL missing');
  if (!token) throw new PoolError('pool_not_configured', 'Pool token missing');
  const root = String(baseUrl).replace(/\/+$/, '');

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
      // Map status to a bounded code; never surface the raw body.
      const code =
        response.status === 401 || response.status === 403
          ? 'pool_auth_failed'
          : response.status === 404
            ? 'pool_not_found'
            : response.status === 409
              ? 'pool_conflict'
              : response.status === 422
                ? 'no_eligible_profile'
                : 'pool_http_error';
      throw new PoolError(code, `Kanso Pool request failed (${response.status})`);
    }
    return parsed ?? {};
  }

  return {
    /** GET /health -> { ok, schemaVersion } (bounded fields only). */
    async health() {
      const body = await request('GET', '/health');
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
    async acquire({ consumerId, requestId, purpose, excludeProfiles, ttlSeconds }) {
      const body = await request('POST', '/api/v1/leases/acquire', {
        consumerId,
        requestId,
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
    async activate({ leaseId, leaseToken, terminalRef }) {
      const ref = boundedString(terminalRef);
      if (!ref) throw new PoolError('invalid_terminal_ref', 'terminalRef invalid');
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/activate`, {
        leaseToken,
        terminalRef: ref,
      });
      return { ok: true };
    },

    /** POST /api/v1/leases/:id/renew -> { renewAfterSeconds, expiresAt } */
    async renew({ leaseId, leaseToken, ttlSeconds }) {
      const body = await request(
        'POST',
        `/api/v1/leases/${encodeURIComponent(leaseId)}/renew`,
        { leaseToken, ttlSeconds },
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

    /** POST /api/v1/leases/:id/release with a bounded reason. */
    async release({ leaseId, leaseToken, reason }) {
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/release`, {
        leaseToken,
        reason: boundedFailCode(reason),
      });
      return { ok: true };
    },

    /** POST /api/v1/leases/:id/fail with a bounded code only. */
    async fail({ leaseId, leaseToken, code }) {
      await request('POST', `/api/v1/leases/${encodeURIComponent(leaseId)}/fail`, {
        leaseToken,
        code: boundedFailCode(code),
      });
      return { ok: true };
    },
  };
}
