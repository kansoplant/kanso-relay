// Local pre-submit preflight: model / policy / process / thread /
// idle / integrity (J-A1).
//
// Admission permission says the server still allows the inject; it
// says nothing about the local target. Before `inject_started` the
// sidecar must also observe, freshly, that the exact registered
// thread/process is the expected one, running the expected model
// under the expected policy, idle (never steer a busy session), with
// rollout/event integrity readable. Any check false, stale, future-
// dated or bound to a different registration/generation/thread/home
// fails closed before submit. The concrete observation mechanism is
// the wrapper slice's; this port fixes the semantics the gate needs.

import { LocalAttemptProjection } from './projections';

export interface PreflightRequest {
  /** Local projection: preflight never leaves the machine. */
  binding: LocalAttemptProjection;
  admissionId: string;
}

export interface PreflightObservation {
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  providerThreadRef: string;
  homeIdentityLocal: string;
  /** Expected model is selected for this thread/process. */
  modelOk: boolean;
  /** Sandbox/approval policy matches the registration expectation. */
  policyOk: boolean;
  /** The exact expected process/session is live. */
  processOk: boolean;
  /** The exact thread is loaded and is the registered one. */
  threadOk: boolean;
  /** Session is idle; a busy session is deferred, never steered. */
  idle: boolean;
  /** Rollout/event integrity for the thread is readable and exact. */
  integrityOk: boolean;
  observedAtMs: number;
  reasonCode?: string;
}

export interface PreflightChecker {
  check(request: PreflightRequest): Promise<PreflightObservation>;
}

export type PreflightVerdict =
  | { ok: true; observedAtMs: number }
  | { ok: false; reasonCode: string };

const CHECKS = [
  ['modelOk', 'preflight_model_mismatch'],
  ['policyOk', 'preflight_policy_mismatch'],
  ['processOk', 'preflight_process_mismatch'],
  ['threadOk', 'preflight_thread_mismatch'],
  ['idle', 'preflight_not_idle'],
  ['integrityOk', 'preflight_integrity_failed'],
] as const;

/**
 * Evaluate one observation at gate-exit time. Freshness is judged
 * against `nowMs` AFTER all gate awaits, so an observation taken
 * before a long Pool/permission wait cannot authorise the submit.
 */
export function evaluatePreflight(
  observation: PreflightObservation | null | undefined,
  request: PreflightRequest,
  nowMs: number,
  maxAgeMs: number,
): PreflightVerdict {
  if (!observation || !Number.isFinite(observation.observedAtMs)) {
    return { ok: false, reasonCode: 'preflight_unknown' };
  }
  const b = request.binding;
  if (
    observation.registrationId !== b.registrationId ||
    observation.registrationGeneration !== b.registrationGeneration ||
    observation.sessionGeneration !== b.sessionGeneration ||
    observation.providerThreadRef !== b.providerThreadRef ||
    observation.homeIdentityLocal !== b.homeIdentityLocal
  ) {
    return { ok: false, reasonCode: 'preflight_binding_mismatch' };
  }
  for (const [field, reasonCode] of CHECKS) {
    if (observation[field] !== true) return { ok: false, reasonCode };
  }
  if (observation.observedAtMs > nowMs) {
    return { ok: false, reasonCode: 'preflight_observation_from_future' };
  }
  if (nowMs - observation.observedAtMs > maxAgeMs) {
    return { ok: false, reasonCode: 'preflight_observation_stale' };
  }
  return { ok: true, observedAtMs: observation.observedAtMs };
}
