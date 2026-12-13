// Non-secret session state for the pool launcher (ADR-0021).
//
// May store: leaseId, profile, terminalRef, timestamps, rotation
// counters. NEVER: Relay token, Pool token, leaseToken, message
// content, provider body. The lease token lives in memory only; a
// restart that finds a session record without the token must enter
// reconcile-required instead of acquiring a duplicate terminal.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const STATE_VERSION = 1;
const PROFILE_PATTERN = /^tk[1-9][0-9]*$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanSession(value) {
  if (!isPlainObject(value)) return null;
  const { leaseId, profile, terminalRef, acquiredAt, expiresAt } = value;
  if (typeof leaseId !== 'string' || leaseId === '' || leaseId.length > 200) {
    return null;
  }
  if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) return null;
  if (
    terminalRef !== null &&
    (typeof terminalRef !== 'string' || terminalRef.length > 200)
  ) {
    return null;
  }
  if (!Number.isFinite(acquiredAt)) return null;
  return {
    leaseId,
    profile,
    terminalRef: terminalRef ?? null,
    acquiredAt,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

function cleanRotations(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((ts) => Number.isFinite(ts));
}

export function createSessionState({ statePath, now = () => Date.now() } = {}) {
  if (!statePath) throw new Error('createSessionState: statePath is required');

  let state = load();

  function load() {
    if (!existsSync(statePath)) return { session: null, rotations: [], restarts: [] };
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    } catch {
      parsed = undefined;
    }
    if (!isPlainObject(parsed) || parsed.version !== STATE_VERSION) {
      try {
        renameSync(statePath, `${statePath}.corrupt-${now()}`);
      } catch {
        // Start fresh in memory; next persist overwrites atomically.
      }
      return { session: null, rotations: [], restarts: [] };
    }
    // Copy only known non-secret fields, whatever else the file holds.
    return {
      session: cleanSession(parsed.session),
      rotations: cleanRotations(parsed.rotations),
      restarts: cleanRotations(parsed.restarts),
    };
  }

  let tmpCounter = 0;
  function persist() {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.tmp-${process.pid}-${tmpCounter++}`;
    const payload = JSON.stringify(
      { version: STATE_VERSION, session: state.session, rotations: state.rotations, restarts: state.restarts ?? [] },
      null,
      2,
    );
    writeFileSync(tmpPath, `${payload}\n`, 'utf8');
    renameSync(tmpPath, statePath);
  }

  return {
    getSession() {
      return state.session ? { ...state.session } : null;
    },
    setSession(session) {
      state.session = cleanSession(session);
      persist();
      return state.session ? { ...state.session } : null;
    },
    clearSession() {
      state.session = null;
      persist();
    },
    /** Rotation timestamps inside the window ending at `at`. */
    rotationsInWindow(windowMs, at = now()) {
      state.rotations = state.rotations.filter((ts) => at - ts < windowMs);
      return [...state.rotations];
    },
    restartsInWindow(windowMs, at = now()) {
      state.restarts = (state.restarts ?? []).filter((ts) => at - ts < windowMs);
      return [...state.restarts];
    },
    recordRestart(at = now()) {
      state.restarts = [...(state.restarts ?? []), at];
      persist();
      return [...state.restarts];
    },
    recordRotation(at = now()) {
      state.rotations.push(at);
      persist();
      return [...state.rotations];
    },
    snapshot() {
      return JSON.parse(JSON.stringify({ version: STATE_VERSION, ...state }));
    },
  };
}
