/**
 * WP-C — Orca automation fallback evaluation.
 *
 * Pure function, no I/O. The fallback automation's precheck
 * (`node bin/orca-wake.mjs precheck`, WP-D) uses this to decide whether
 * an Orca session should be woken because a KANSO Relay queue entry has
 * stayed pending beyond the grace period. This module never claims or
 * ACKs anything; the woken agent does that. See ../CONTRACT.md.
 */

const DEFAULT_GRACE_MS = 60_000;

/**
 * Parse a timestamp that may be epoch milliseconds (number or numeric
 * string), an ISO string, or a Date.
 *
 * @param {unknown} value
 * @returns {number | null} epoch ms, or null when unparseable.
 */
function parseTimestampMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    // A bare numeric string is epoch ms; Date.parse would misread it
    // (e.g. as a year), so handle it before falling back to Date.parse.
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const ms = Number(trimmed);
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Decide whether the fallback automation should wake a session.
 *
 * Wake iff at least one entry has been pending strictly longer than
 * `graceMs` (age exactly equal to `graceMs` does not wake). Entries
 * whose `pendingSince` cannot be parsed are skipped for age purposes;
 * if entries exist but none of them parse, the result is no wake with
 * reason 'no-parseable-pending-timestamps' (never wake on bad data —
 * Relay still holds and retries the message).
 *
 * @param {object} input
 * @param {Array<{ entryId: string, pendingSince: string | number | Date }>} [input.entries]
 * @param {number | Date} [input.now] epoch ms or Date; defaults to Date.now().
 * @param {number} [input.graceMs] grace period in ms; defaults to 60_000.
 * @returns {{ shouldWake: boolean,
 *             reason: 'no-pending' | 'within-grace' | 'grace-exceeded' | 'no-parseable-pending-timestamps',
 *             oldestAgeMs: number,
 *             staleEntryIds: string[] }}
 *   `staleEntryIds` lists entries older than the grace period, oldest
 *   first. `oldestAgeMs` is the age of the oldest parseable entry,
 *   clamped at 0 (0 when there is no parseable entry).
 */
export function evaluateFallback({ entries, now, graceMs = DEFAULT_GRACE_MS, watcherHealth = null } = {}) {
  // Fallback must detect a stale watcher, not only stale pending
  // entries: a dead watcher with a leftover PID file silently
  // disables auto-launch (incident 2026-12-13).
  const watcherStale =
    watcherHealth != null && watcherHealth.alive !== true;
  if (entries == null) entries = [];
  if (!Array.isArray(entries)) {
    throw new TypeError('evaluateFallback: entries must be an array');
  }
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) {
    throw new RangeError('evaluateFallback: graceMs must be a finite number >= 0');
  }

  const nowMs = now === undefined ? Date.now() : parseTimestampMs(now);
  if (nowMs === null) {
    throw new TypeError('evaluateFallback: now must be epoch ms or a valid Date');
  }

  if (entries.length === 0) {
    if (watcherStale) {
      // Stale watcher alone never wakes a model: no pending work
      // means no agent turn. Surface for restart policy/operator
      // instead (restartRecommended), exit skip.
      return { shouldWake: false, reason: 'watcher-stale-no-pending', oldestAgeMs: 0, staleEntryIds: [], watcherStale: true, restartRecommended: true };
    }
    return { shouldWake: false, reason: 'no-pending', oldestAgeMs: 0, staleEntryIds: [], watcherStale: false };
  }

  const parsed = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? {};
    const pendingSinceMs = parseTimestampMs(entry.pendingSince);
    if (pendingSinceMs === null) continue;
    parsed.push({
      entryId: entry.entryId,
      pendingSinceMs,
      ageMs: nowMs - pendingSinceMs,
      index,
    });
  }

  if (parsed.length === 0) {
    return {
      reason: watcherStale ? 'watcher-stale' : 'no-parseable-pending-timestamps',
      oldestAgeMs: 0,
      staleEntryIds: [],
      watcherStale,
      shouldWake: watcherStale,
    };
  }

  const oldestAgeMs = Math.max(0, ...parsed.map((entry) => entry.ageMs));

  const staleEntryIds = parsed
    .filter((entry) => entry.ageMs > graceMs)
    .sort((a, b) => a.pendingSinceMs - b.pendingSinceMs || a.index - b.index)
    .map((entry) => entry.entryId);

  if (staleEntryIds.length > 0) {
    return { shouldWake: true, reason: 'grace-exceeded', oldestAgeMs, staleEntryIds, watcherStale };
  }
  if (watcherStale) {
    return { shouldWake: true, reason: 'watcher-stale', oldestAgeMs, staleEntryIds: [], watcherStale: true };
  }
  return { shouldWake: false, reason: 'within-grace', oldestAgeMs, staleEntryIds: [], watcherStale: false };
}
