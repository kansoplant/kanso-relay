// Wake registry: remembers which queue entries were already woken, and
// when, so the watcher sends at most one wake per entry per cooldown.
//
// State carries IDs and timestamps only — never message content, never
// the Relay token. KANSO Relay stays the source of truth; losing this
// file only means a duplicate (harmless) wake, never lost work.
//
// Synchronous fs on purpose: this is a spike and the file is tiny.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const STATE_VERSION = 1;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidState(value) {
  if (!isPlainObject(value) || value.version !== STATE_VERSION) return false;
  if (!isPlainObject(value.wakes)) return false;
  for (const entry of Object.values(value.wakes)) {
    if (!isPlainObject(entry)) return false;
    if (!Number.isFinite(entry.firstWakeAt)) return false;
    if (!Number.isFinite(entry.lastWakeAt)) return false;
    if (!Number.isFinite(entry.count)) return false;
  }
  return true;
}

export function createWakeRegistry({
  statePath,
  ttlMs = 86_400_000,
  now = () => Date.now(),
} = {}) {
  if (!statePath) {
    throw new Error('createWakeRegistry: statePath is required');
  }

  let wakes = load();

  function load() {
    if (!existsSync(statePath)) return {};
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    } catch {
      parsed = undefined;
    }
    if (!isValidState(parsed)) {
      // Corrupt state must never take the watcher down: move it aside
      // for inspection and start fresh. Worst case is a duplicate wake.
      try {
        renameSync(statePath, `${statePath}.corrupt-${now()}`);
      } catch {
        // If even the rename fails, still start fresh in memory; the
        // next persist will overwrite the corrupt file atomically.
      }
      return {};
    }
    // Copy only the known fields, even if the file somehow has more.
    const clean = {};
    for (const [key, entry] of Object.entries(parsed.wakes)) {
      clean[key] = {
        firstWakeAt: entry.firstWakeAt,
        lastWakeAt: entry.lastWakeAt,
        count: entry.count,
      };
    }
    return clean;
  }

  let tmpCounter = 0;
  function persist() {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.tmp-${process.pid}-${tmpCounter++}`;
    const payload = JSON.stringify(
      { version: STATE_VERSION, wakes },
      null,
      2,
    );
    writeFileSync(tmpPath, `${payload}\n`, 'utf8');
    // Same-directory rename: atomic replace on POSIX and Windows.
    renameSync(tmpPath, statePath);
  }

  return {
    shouldWake(key, cooldownMs) {
      const entry = wakes[String(key)];
      if (!entry) return true;
      return now() - entry.lastWakeAt >= cooldownMs;
    },

    recordWake(key) {
      const id = String(key);
      const at = now();
      const existing = wakes[id];
      wakes[id] = existing
        ? {
            firstWakeAt: existing.firstWakeAt,
            lastWakeAt: at,
            count: existing.count + 1,
          }
        : { firstWakeAt: at, lastWakeAt: at, count: 1 };
      persist();
      return { ...wakes[id] };
    },

    prune() {
      const cutoff = now() - ttlMs;
      let removed = 0;
      for (const [key, entry] of Object.entries(wakes)) {
        if (entry.lastWakeAt < cutoff) {
          delete wakes[key];
          removed += 1;
        }
      }
      persist();
      return removed;
    },

    snapshot() {
      return JSON.parse(
        JSON.stringify({ version: STATE_VERSION, wakes }),
      );
    },
  };
}
