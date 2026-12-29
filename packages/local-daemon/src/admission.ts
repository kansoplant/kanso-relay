// Admission grant + live inject permission (J-A1).
//
// A grant is historical: it proves admission committed at `admittedAt`
// for the exact server binding. It is NOT standing permission to
// inject. Live permission is separate (`injectPermission`, S1
// semantics): checked at `checkedAtMs`, bounded by `validUntilMs`
// (claim lease / message expiry on the server). A replayed or
// looked-up grant with `allowed: false` still proves admission once
// committed, so evidence can be reconciled, but must never inject.
//
// The sidecar therefore retains the exact grant (admissionId, binding,
// permission, expiry) in the journal and, at the pre-submit gate,
// rechecks CURRENT permission with the server as the last awaited
// step before `inject_started`. A grant whose binding differs in any
// field, or a permission that is denied, unknown or about to expire,
// fails closed before any submit. Wire encoding (ISO timestamps on
// the server) is the adapter's job; this port speaks epoch ms.

import { AttemptBinding, RecordDetail } from './types';
import {
  ServerAttemptProjection, assertServerProjectionClean,
  serverProjectionMismatches, serverProjectionOf,
} from './projections';
import { ContinuityAnchor } from './continuity-anchor';

export interface InjectPermission {
  allowed: boolean;
  checkedAtMs: number;
  /** Permission cannot outlive this instant; null when denied. */
  validUntilMs: number | null;
  denialCode: string | null;
}

export interface AdmissionGrant {
  admissionId: string;
  admittedAtMs: number;
  /** True when this response replays an earlier committed grant. */
  idempotentReplay: boolean;
  /** Exact server binding the grant was issued for. */
  binding: ServerAttemptProjection;
  injectPermission: InjectPermission;
}

export type AdmissionResult =
  | { kind: 'granted'; grant: AdmissionGrant }
  | { kind: 'denied'; reasonCode: string }
  | { kind: 'unknown'; reasonCode: string };

export interface AdmissionRequest {
  /** Server projection only; local home/thread fields never sent. */
  binding: ServerAttemptProjection;
  /** Journal tail after intent_prepared; server anchors continuity here. */
  journalAnchor: ContinuityAnchor;
}

export interface PermissionRecheckRequest {
  binding: ServerAttemptProjection;
  admissionId: string;
  /** Journal tail after admission_granted was fsynced. */
  journalAnchor: ContinuityAnchor;
}

export interface AdmissionClient {
  requestAdmission(request: AdmissionRequest): Promise<AdmissionResult>;
  /**
   * Fresh current-permission check for an already-granted admission.
   * Must evaluate live server state (lease, registration, route epoch,
   * both generations, holds), never replay the grant's old permission.
   * Throwing or returning a malformed permission is treated as unknown
   * and fails closed at the gate.
   */
  recheckInjectPermission(
    request: PermissionRecheckRequest,
  ): Promise<InjectPermission>;
}

export function admissionRequestOf(
  binding: AttemptBinding,
  journalAnchor: ContinuityAnchor,
): AdmissionRequest {
  const projection = serverProjectionOf(binding);
  assertServerProjectionClean(projection);
  return { binding: projection, journalAnchor };
}

export function permissionRecheckRequestOf(
  binding: AttemptBinding,
  admissionId: string,
  journalAnchor: ContinuityAnchor,
): PermissionRecheckRequest {
  const projection = serverProjectionOf(binding);
  assertServerProjectionClean(projection);
  return { binding: projection, admissionId, journalAnchor };
}

export type PermissionVerdict =
  | { ok: true; validUntilMs: number }
  | { ok: false; reasonCode: string };

/**
 * Strict runtime shape/consistency check for a permission response
 * (I-01-R1). The port's static type is not proof: `allowed` must be a
 * literal boolean (never a truthy string), timing fields must be
 * well-formed, and allowed/denial/deadline must not contradict each
 * other -- allowed requires a finite deadline and no denial code,
 * denied requires a non-empty denial code. Every authorization
 * boundary (grant intake, pre-submit gate, final gate after wrapper
 * awaits) must run this same check; a malformed or contradictory
 * response is unknown/fail-closed, never coerced.
 */
export function injectPermissionWellFormed(
  permission: InjectPermission | null | undefined,
): permission is InjectPermission {
  return permission !== null && typeof permission === 'object' &&
    typeof permission.allowed === 'boolean' &&
    Number.isFinite(permission.checkedAtMs) &&
    (permission.validUntilMs === null ||
      Number.isFinite(permission.validUntilMs)) &&
    (permission.denialCode === null ||
      (typeof permission.denialCode === 'string' &&
        permission.denialCode.length > 0)) &&
    (permission.allowed
      ? Number.isFinite(permission.validUntilMs) &&
        permission.denialCode === null
      : typeof permission.denialCode === 'string');
}

/**
 * Validate a permission snapshot at a point in time. `allowed` alone
 * is never enough: the permission must still cover `minValidityMs`
 * past `nowMs`, so it cannot expire between the gate and the submit.
 */
export function evaluateInjectPermission(
  permission: InjectPermission | null | undefined,
  nowMs: number,
  minValidityMs: number,
): PermissionVerdict {
  if (!injectPermissionWellFormed(permission)) {
    return { ok: false, reasonCode: 'inject_permission_unknown' };
  }
  if (!permission.allowed) {
    return {
      ok: false,
      reasonCode: `inject_permission_denied:${permission.denialCode}`,
    };
  }
  if (permission.validUntilMs! - nowMs < minValidityMs) {
    return { ok: false, reasonCode: 'inject_permission_expired' };
  }
  return { ok: true, validUntilMs: permission.validUntilMs! };
}

/**
 * Validate a retained grant against the exact attempt binding and the
 * current time. Returns a reason code, or null when the grant's
 * binding matches exactly and its permission is currently usable.
 * The pre-submit gate still rechecks fresh permission afterwards;
 * this check only rejects a grant that was never for this attempt or
 * whose permission is already dead on arrival.
 */
export function grantRejectionReason(
  grant: AdmissionGrant | null | undefined,
  binding: AttemptBinding,
  nowMs: number,
  minValidityMs: number,
): string | null {
  if (!grant || !grant.admissionId || !grant.binding ||
      !Number.isFinite(grant.admittedAtMs)) {
    return 'admission_grant_malformed';
  }
  const mismatches = serverProjectionMismatches(
    grant.binding, serverProjectionOf(binding),
  );
  if (mismatches.length > 0) {
    return `admission_grant_binding_mismatch:${mismatches.join(',')}`;
  }
  const verdict = evaluateInjectPermission(
    grant.injectPermission, nowMs, minValidityMs,
  );
  return verdict.ok ? null : verdict.reasonCode;
}

/**
 * Structural intake validation for a grant as it arrives from the
 * admission port, before anything is journaled. The port's static
 * type is not proof at runtime: a grant missing `injectPermission`
 * used to throw inside `grantDetail` after `intent_prepared`, and a
 * grant missing `admittedAtMs`/`idempotentReplay` used to journal
 * and inject. This check is deliberately structural only -- exact
 * binding plus well-formed scalar/permission fields. The permission
 * VERDICT (denied, expired, about to expire) is not judged here: a
 * historical grant may legitimately carry `allowed: false`, and the
 * pre-submit gate's fresh recheck is the authoritative live check.
 * Returns a reason code, or null when the grant may be retained.
 */
export function grantIntakeRejectionReason(
  grant: AdmissionGrant | null | undefined,
  binding: AttemptBinding,
): string | null {
  const permissionWellFormed =
    injectPermissionWellFormed(grant?.injectPermission);
  if (!grant || typeof grant.admissionId !== 'string' ||
      !grant.admissionId || !Number.isFinite(grant.admittedAtMs) ||
      typeof grant.idempotentReplay !== 'boolean' ||
      !permissionWellFormed) {
    return 'admission_grant_malformed';
  }
  const mismatches = serverProjectionMismatches(
    grant.binding, serverProjectionOf(binding),
  );
  if (mismatches.length > 0) {
    return `admission_grant_binding_mismatch:${mismatches.join(',')}`;
  }
  return null;
}

/** Scalar journal detail retaining the exact grant + permission. */
export function grantDetail(grant: AdmissionGrant): RecordDetail {
  return {
    admissionId: grant.admissionId,
    admittedAtMs: grant.admittedAtMs,
    admissionIdempotentReplay: grant.idempotentReplay,
    permissionAllowed: grant.injectPermission.allowed,
    permissionCheckedAtMs: grant.injectPermission.checkedAtMs,
    permissionValidUntilMs: grant.injectPermission.validUntilMs,
    permissionDenialCode: grant.injectPermission.denialCode,
  };
}

export interface RetainedGrant {
  admissionId: string;
  admittedAtMs: number | null;
  permission: InjectPermission | null;
}

/** Read the retained grant facts back from journal detail scalars. */
export function retainedGrantFromDetail(
  detail: RecordDetail,
): RetainedGrant | null {
  if (typeof detail.admissionId !== 'string' || !detail.admissionId) {
    return null;
  }
  const permission: InjectPermission | null =
    typeof detail.permissionAllowed === 'boolean' &&
    typeof detail.permissionCheckedAtMs === 'number'
      ? {
          allowed: detail.permissionAllowed,
          checkedAtMs: detail.permissionCheckedAtMs,
          validUntilMs: typeof detail.permissionValidUntilMs === 'number'
            ? detail.permissionValidUntilMs : null,
          denialCode: typeof detail.permissionDenialCode === 'string'
            ? detail.permissionDenialCode : null,
        }
      : null;
  return {
    admissionId: detail.admissionId,
    admittedAtMs: typeof detail.admittedAtMs === 'number'
      ? detail.admittedAtMs : null,
    permission,
  };
}
