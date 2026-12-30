// Shared fail-closed helpers for qualification evidence (plan v3
// P6/P7). Evidence bundles are untrusted input produced on another
// machine/session: exact field sets only, no secret material, no
// absolute paths, no free-text claim that a validator cannot check.
// A validator returning ok means the *evidence shape and binding*
// match the expectation; it never runs the Windows/Codex action.

import { canonicalJson, sha256Hex } from './journal-record';

export interface EvidenceVerdict {
  ok: boolean;
  reasonCodes: string[];
  /** Digest of the canonical evidence; null when shape is unusable. */
  evidenceDigest: string | null;
}

export type Record_ = Record<string, unknown>;

export function isRecord(value: unknown): value is Record_ {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function exactKeys(
  value: unknown,
  keys: readonly string[],
  label: string,
  reasons: string[],
): value is Record_ {
  if (!isRecord(value)) {
    reasons.push(`${label}_not_object`);
    return false;
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length ||
      actual.some((key, i) => key !== expected[i])) {
    reasons.push(`${label}_field_set_mismatch`);
    return false;
  }
  return true;
}

export function isEvidenceString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
export function isSha256Digest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_DIGEST.test(value);
}

const BARE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function isBareRef(value: unknown): value is string {
  return typeof value === 'string' && BARE_REF.test(value) &&
    !value.includes('..');
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

export function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

const SECRET_KEY =
  /^(token|tokenValue|secret|password|privateKey|credentialValue|apiKey|authorization)$/i;
const ABSOLUTE_PATH = /^([A-Za-z]:[\\/]|\\\\|\/(home|Users|etc|var|tmp|root)\/)/;

/** Reject secret-bearing keys and absolute paths anywhere nested. */
export function scanForLeaks(value: unknown, reasons: string[]): void {
  if (typeof value === 'string') {
    if (ABSOLUTE_PATH.test(value) || /^Bearer\s/i.test(value)) {
      reasons.push('evidence_contains_path_or_credential');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scanForLeaks(item, reasons);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) reasons.push('evidence_contains_secret_field');
    scanForLeaks(child, reasons);
  }
}

export function finishVerdict(
  evidence: unknown,
  reasons: string[],
): EvidenceVerdict {
  const unique = [...new Set(reasons)].sort();
  return {
    ok: unique.length === 0,
    reasonCodes: unique,
    evidenceDigest: isRecord(evidence)
      ? `sha256:${sha256Hex(canonicalJson(evidence))}`
      : null,
  };
}

/** Freshness: not from the future (small skew), not older than maxAge. */
export function checkFresh(
  observedAt: unknown,
  nowMs: number,
  maxAgeMs: number,
  label: string,
  reasons: string[],
): void {
  if (!isFiniteTimestamp(observedAt)) {
    reasons.push(`${label}_timestamp_invalid`);
    return;
  }
  if (observedAt > nowMs + 60_000) reasons.push(`${label}_from_future`);
  if (nowMs - observedAt > maxAgeMs) reasons.push(`${label}_stale`);
}
