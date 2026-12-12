// WP-A — Relay pending probe (see ../CONTRACT.md).
//
// Read-only metadata probe: GET /queue?status=pending returns queue-entry
// metadata only (docs/api/rest.md §5.7). This module never claims, never
// ACKs, and never logs or stores the token or any message content. Only the
// five metadata fields in the contract are copied out of the response; every
// other field is dropped, even if the response unexpectedly contains one
// (e.g. a `text` field).

export class ProbeError extends Error {
  /**
   * @param {string} message Must never contain the token or response body.
   * @param {'http'|'network'|'parse'} code
   */
  constructor(message, code) {
    super(message);
    this.name = 'ProbeError';
    this.code = code;
  }
}

const USER_AGENT = 'kanso-orca-wake/0.1.0 (relay pending probe)';

/**
 * Probe the caller's own Relay mailbox for pending entries.
 *
 * Programming errors (missing/invalid arguments) throw TypeError — they are
 * caller bugs, not probe failures. Runtime failures throw ProbeError with
 * code 'http' | 'network' | 'parse'; error messages carry at most the HTTP
 * status code, never the token and never the response body.
 *
 * @param {{ relayUrl: string, token: string, fetchImpl?: typeof fetch, limit?: number }} opts
 * @returns {Promise<{ entries: Array<{ entryId: string, messageId: string,
 *   recipientHandle: string, pendingSince: string, attemptCount: number }> }>}
 */
export async function probePending({ relayUrl, token, fetchImpl = fetch, limit = 50 } = {}) {
  if (typeof relayUrl !== 'string' || relayUrl.trim() === '') {
    throw new TypeError('probePending: relayUrl must be a non-empty string');
  }
  if (typeof token !== 'string' || token === '') {
    throw new TypeError('probePending: token must be a non-empty string');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('probePending: fetchImpl must be a function');
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new TypeError('probePending: limit must be a positive integer');
  }

  // Normalise trailing slashes so "https://host/" and "https://host" agree,
  // while preserving any path prefix in relayUrl.
  const base = relayUrl.replace(/\/+$/, '');
  const url = `${base}/queue?status=pending&limit=${encodeURIComponent(limit)}`;

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
    });
  } catch {
    // Deliberately drop the original error: its message is not needed here
    // and must never become a channel for the token or other secrets.
    throw new ProbeError('Relay pending probe failed: network error', 'network');
  }

  const status = response?.status;
  const ok = typeof response?.ok === 'boolean'
    ? response.ok
    : Number.isInteger(status) && status >= 200 && status < 300;
  if (!ok) {
    // Do not read the body at all — only the status code is reported.
    const statusText = Number.isInteger(status) ? `HTTP ${status}` : 'HTTP error';
    throw new ProbeError(`Relay pending probe failed: ${statusText}`, 'http');
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ProbeError('Relay pending probe failed: invalid JSON response', 'parse');
  }

  // PaginatedResponse<QueueEntryDto> { data, total, limit, offset };
  // tolerate a bare array for robustness.
  const rows = Array.isArray(payload)
    ? payload
    : (payload !== null && typeof payload === 'object' && Array.isArray(payload.data)
      ? payload.data
      : null);
  if (rows === null) {
    throw new ProbeError('Relay pending probe failed: unexpected response shape', 'parse');
  }

  const entries = rows.map((row) => {
    if (
      row === null || typeof row !== 'object'
      || typeof row.id !== 'string'
      || typeof row.messageId !== 'string'
      || typeof row.recipientHandle !== 'string'
      || typeof row.createdAt !== 'string'
      || typeof row.attemptCount !== 'number'
    ) {
      throw new ProbeError('Relay pending probe failed: malformed queue entry', 'parse');
    }
    // Copy exactly the contract's metadata fields — nothing else.
    return {
      entryId: row.id,
      messageId: row.messageId,
      recipientHandle: row.recipientHandle,
      pendingSince: row.createdAt,
      attemptCount: row.attemptCount,
    };
  });

  return { entries };
}
