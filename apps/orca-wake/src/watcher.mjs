// Watcher core: one tick = probe Relay for pending entries, wake Orca
// once per entry per cooldown. Wake only — this layer never claims or
// ACKs; the woken agent does that against KANSO Relay, which remains
// the durable source of truth. Duplicate wakes are therefore harmless.
//
// Logs carry metadata only ({ event, entryId, messageId }): never the
// token, never message content.

import { buildWakeText } from './orca-inbox.mjs';
import { evaluateFallback } from './fallback.mjs';
import { wakeDiagnostic } from './wake-diagnostics.mjs';

/**
 * @param {object} deps
 * @param {() => Promise<{ entries: object[] }>} deps.probe
 *   WP-A probePending with config already bound.
 * @param {{ wakeOnce: ({ text: string }) => Promise<unknown> }} deps.inbox
 * @param {ReturnType<import('./state.mjs').createWakeRegistry>} deps.registry
 * @param {number} [deps.cooldownMs]
 * @param {(entry: object) => void} [deps.log] metadata-only log sink
 * @param {({ text: string }) => Promise<{ ok: boolean }>} [deps.ensureTarget]
 *   optional account-aware wake targeting (session supervisor)
 * @returns {Promise<{ probed: number, woken: string[],
 *   skippedCooldown: string[], unavailable: boolean }>}
 *
 * A probe failure is rethrown for the caller to handle. An Orca
 * failure is NOT recorded in the registry — the entry stays eligible
 * for the next tick and for the fallback automation layer.
 */
export async function runTick({
  probe,
  inbox,
  registry,
  cooldownMs = 300_000,
  log = () => {},
  ensureTarget = null,
}) {
  const { entries } = await probe();
  const list = Array.isArray(entries) ? entries : [];

  const woken = [];
  const skippedCooldown = [];
  let unavailable = false;

  for (const entry of list) {
    const key = entry.entryId ?? entry.messageId;
    const meta = {
      entryId: entry.entryId ?? null,
      messageId: entry.messageId ?? null,
    };
    if (key == null) {
      // No stable ID means no dedupe key; waking blind could spam.
      log({ event: 'wake-skipped-no-id', ...meta });
      continue;
    }
    if (!registry.shouldWake(key, cooldownMs)) {
      skippedCooldown.push(key);
      log({ event: 'wake-skipped-cooldown', ...meta });
      continue;
    }
    try {
      // ensureTarget (pool launcher, ADR-0021) supersedes the plain
      // fast path when configured; both return { ok } and neither
      // claims/ACKs. A non-ok result is never recorded as a wake.
      const wake = ensureTarget
        ? await ensureTarget({
            text: buildWakeText(entry),
            entryId: entry.entryId ?? null,
            messageId: entry.messageId ?? null,
            recipientHandle: entry.recipientHandle ?? null,
          })
        : await inbox.wakeOnce({ text: buildWakeText(entry) });
      if (wake?.ok !== true) {
        unavailable = true;
        log({ event: 'wake-unavailable', ...meta, ...wakeDiagnostic(wake) });
        continue;
      }
    } catch (error) {
      unavailable = true;
      log({ event: 'wake-unavailable', ...meta, ...wakeDiagnostic(error) });
      continue;
    }
    registry.recordWake(key);
    woken.push(key);
    log({ event: 'wake-sent', ...meta });
  }

  return { probed: list.length, woken, skippedCooldown, unavailable };
}

/**
 * Precheck for the (initially disabled) Orca automation fallback.
 * Runs inside automation, so it never throws: a probe failure is
 * reported as exitCode 1 instead.
 *
 * Exit codes: 0 = wake a session, 3 = skip (no work / within grace,
 * no model run), 1 = probe error.
 */
export async function runPrecheck({
  probe,
  graceMs = 60_000,
  now = Date.now(),
  watcherHealth = null,
}) {
  let entries;
  try {
    ({ entries } = await probe());
  } catch {
    return {
      exitCode: 1,
      shouldWake: false,
      reason: 'probe-error',
      oldestAgeMs: null,
    };
  }
  const result = evaluateFallback({
    entries: Array.isArray(entries) ? entries : [],
    now,
    graceMs,
    watcherHealth,
  });
  return {
    exitCode: result.shouldWake ? 0 : 3,
    shouldWake: result.shouldWake,
    reason: result.reason,
    oldestAgeMs: result.oldestAgeMs ?? null,
  };
}
