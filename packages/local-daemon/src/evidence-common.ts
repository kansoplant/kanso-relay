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
  /**
   * `schema`: bundle shape/clock/ref is malformed, so it proves
   * nothing either way. `qualification`: shape is usable but the
   * evidence does not qualify (stale, mismatch, case not passing).
   * `mixed`: both. `none`: ok.
   */
  failureKind: 'none' | 'schema' | 'qualification' | 'mixed';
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
/**
 * Issued project credentials are exactly `kr_` (agent), `kn_` (node)
 * or `kv_` (viewer) + 32 random bytes as 64 hex chars. That full
 * format anywhere in a string is credential material, never a ref,
 * even embedded in an otherwise-valid opaque/provenance ref. A short
 * `kr_`/`kn_`/`kv_` prefix alone is not an issued credential, and
 * `sha256:<64 hex>` digest fields carry no such prefix.
 */
const ISSUED_CREDENTIAL = /k[rnv]_[0-9a-f]{64}/i;
export function isBareRef(value: unknown): value is string {
  return typeof value === 'string' && BARE_REF.test(value) &&
    !value.includes('..') && !ISSUED_CREDENTIAL.test(value);
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

export function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Caller clock options are part of the verdict, not trusted input:
 * a NaN/Infinity `nowMs` makes every freshness/expiry comparison
 * false, and an Infinity max-age makes stale evidence pass forever.
 * Fail closed instead of silently disabling the freshness gate.
 */
export function checkClockOptions(
  nowMs: unknown, maxAgeMs: unknown, reasons: string[],
): boolean {
  let valid = true;
  if (!isFiniteTimestamp(nowMs)) {
    reasons.push('now_ms_invalid');
    valid = false;
  }
  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) ||
      maxAgeMs < 0) {
    reasons.push('max_age_invalid');
    valid = false;
  }
  return valid;
}

const CREDENTIAL_SHAPED =
  /^(kv[_-]|gh[pousr]_|github_pat_|glpat-|sk[-_]|rk_live_|xox[baprs]-|AKIA[0-9A-Z]{16}|AIza|Bearer\s|eyJ)/i;
const LONG_HEX = /^[0-9a-f]{32,}$/i;
// Continuous opaque material only: hyphenated human refs stay refs.
const LONG_OPAQUE = /^[A-Za-z0-9+/=]{40,}$/;
const JWT_SHAPED = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** True when a string looks like credential material, not a ref. */
export function isCredentialShaped(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const bare = value.startsWith('token-ref:')
    ? value.slice('token-ref:'.length) : value;
  return ISSUED_CREDENTIAL.test(bare) ||
    CREDENTIAL_SHAPED.test(bare) || LONG_HEX.test(bare) ||
    LONG_OPAQUE.test(bare) || JWT_SHAPED.test(bare) ||
    isSha256Digest(bare);
}

/**
 * A token reference lives in its own namespace (`token-ref:<id>`)
 * so a raw credential can never pass as a reference by shape alone;
 * credential-shaped ids are refused even inside the namespace.
 */
export function isTokenRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('token-ref:') &&
    isBareRef(value.slice('token-ref:'.length)) &&
    value.length <= 'token-ref:'.length + 64 &&
    !isCredentialShaped(value);
}

const SECRET_KEY =
  /^(token|tokenValue|secret|password|privateKey|credentialValue|apiKey|authorization)$/i;
const ABSOLUTE_PATH = /^([A-Za-z]:[\\/]|\\\\|\/(home|Users|etc|var|tmp|root)\/)/;

/**
 * Reject secret-bearing keys, absolute paths and issued-credential
 * full format (`kr_`/`kn_`/`kv_` + 64 hex) anywhere nested, in keys
 * or values. Reason codes are fixed strings: the offending value is
 * never echoed into a verdict.
 */
export function scanForLeaks(value: unknown, reasons: string[]): void {
  if (typeof value === 'string') {
    if (ABSOLUTE_PATH.test(value) || /^Bearer\s/i.test(value) ||
        ISSUED_CREDENTIAL.test(value)) {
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
    if (ISSUED_CREDENTIAL.test(key)) {
      reasons.push('evidence_contains_path_or_credential');
    }
    scanForLeaks(child, reasons);
  }
}

const SCHEMA_REASONS = new Set([
  'schema_version_mismatch', 'evidence_kind_mismatch',
  'evidence_contains_secret_field', 'evidence_contains_path_or_credential',
  'now_ms_invalid', 'max_age_invalid', 'power_loss_claim_invalid',
  'generation_invalid', 'layout_not_digests',
  'expectation_approval_missing', 'crash_case_duplicate_or_unknown',
  'crash_case_evidence_digest_invalid',
  'token_ref_not_namespaced_reference', 'token_ref_credential_shaped',
]);
const SCHEMA_SUFFIX =
  /(_not_object|_field_set_mismatch|_not_array|_duplicate_or_invalid_case|_reason_code_invalid|_evidence_digest_invalid|_timestamp_invalid|_not_digest|_invalid)$/;

function isSchemaReason(code: string): boolean {
  if (code === 'approval_expired_or_invalid') return false;
  return SCHEMA_REASONS.has(code) || SCHEMA_SUFFIX.test(code) ||
    /_unknown_/.test(code);
}

export function finishVerdict(
  evidence: unknown,
  reasons: string[],
): EvidenceVerdict {
  const unique = [...new Set(reasons)].sort();
  const schema = unique.some(isSchemaReason);
  const qualification = unique.some((code) => !isSchemaReason(code));
  return {
    ok: unique.length === 0,
    reasonCodes: unique,
    failureKind: unique.length === 0 ? 'none'
      : schema && qualification ? 'mixed'
        : schema ? 'schema' : 'qualification',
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
  // Invalid clock options already fail the verdict; do not also
  // emit stale/from-future codes computed from NaN/Infinity.
  if (!checkClockOptions(nowMs, maxAgeMs, reasons)) return;
  if (observedAt > nowMs + 60_000) reasons.push(`${label}_from_future`);
  if (nowMs - observedAt > maxAgeMs) reasons.push(`${label}_stale`);
}
