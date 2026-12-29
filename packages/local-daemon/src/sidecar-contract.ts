// Injected sidecar contracts: admission, preflight, submit route,
// canonical confirmation. Wire protocols are open points O1/O3/O4;
// these interfaces fix the semantics the journal ordering relies on.
// Server-bound requests carry the server projection only (no homeRef,
// homeIdentityLocal or providerThreadRef); local ports (Pool,
// preflight, submit) see the local binding.

import { AttemptBinding, AttemptDisposition, RouteOutcomeKind } from './types';
import { Registration } from './registration';
import { PoolLeaseChecker } from './pool-lease';
import { Journal } from './journal';
import { ContinuityAnchor } from './continuity-anchor';
import { AdmissionClient } from './admission';
import { PreflightChecker } from './preflight';
import { SubmitPermit } from './submit-permit';
import { ServerAttemptProjection } from './projections';

export type {
  AdmissionClient, AdmissionGrant, AdmissionRequest, AdmissionResult,
  InjectPermission, PermissionRecheckRequest,
} from './admission';
export type {
  PreflightChecker, PreflightObservation, PreflightRequest,
} from './preflight';
export type { SubmitPermit } from './submit-permit';

export interface SubmitResult {
  outcome: RouteOutcomeKind;
  evidenceId?: string;
  receiptRef?: string;
  reasonCode?: string;
}

export interface SubmitRoute {
  /**
   * Exactly one submit, spending the one-shot permit. The route must
   * `permit.consume(binding, nowMs)` before any side effect; a permit
   * exists only after inject_started is durable.
   */
  submit(permit: SubmitPermit, binding: AttemptBinding): Promise<SubmitResult>;
}

export type ConfirmableDisposition = Exclude<AttemptDisposition, 'in_doubt'>;

export interface CanonicalConfirmationRequest {
  /** Server projection only; local home/thread fields never sent. */
  binding: ServerAttemptProjection;
  admissionId: string | null;
  disposition: ConfirmableDisposition;
  outcome: RouteOutcomeKind | null;
  evidenceId: string | null;
  receiptRef: string | null;
  reasonCode: string | null;
  /** Journal tail after the outcome/disposition record was fsynced. */
  journalAnchor: ContinuityAnchor;
}

export interface CanonicalConfirmer {
  /**
   * 'canonical' only when the server has durably recorded this exact
   * disposition for this commandId. Must be idempotent: confirming the
   * same request again returns 'canonical', never a second disposition.
   */
  confirm(
    request: CanonicalConfirmationRequest,
  ): Promise<'canonical' | 'unknown'>;
}

export interface SidecarDeps {
  registration: Registration;
  journal: Journal;
  pool: PoolLeaseChecker;
  admission: AdmissionClient;
  preflight: PreflightChecker;
  route: SubmitRoute;
  canonical: CanonicalConfirmer;
  /** Pool lease must stay valid at least this long past each check. */
  minLeaseValidityMs?: number;
  /** Inject permission must cover at least this long past the gate. */
  minPermissionValidityMs?: number;
  /** Preflight observation must be at most this old at gate exit. */
  preflightMaxAgeMs?: number;
  nowMs?: () => number;
}

export type AttemptRunResult =
  | { status: 'settled'; disposition: string }
  | { status: 'in_doubt' }
  | { status: 'hold_unknown' }
  | { status: 'canonical_pending'; disposition: ConfirmableDisposition };
