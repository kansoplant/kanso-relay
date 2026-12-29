// One-shot SubmitPermit (J-A1).
//
// The submit route never receives a bare binding it could replay. It
// receives a permit that the sidecar mints only after the
// `inject_started` record is durable (append returned: segment fsync +
// anchor rewrite done), bound to that exact record's seq/hash, the
// exact attempt binding fingerprint, the admissionId and the expected
// Pool lease, and expiring at the earlier of permission/lease expiry.
// `consume` succeeds exactly once, for the exact binding, before
// expiry (now >= validUntilMs is expired, matching S1); a second consume, a different binding or an expired permit
// throws fail-closed. Minting requires presenting the durable
// inject_started record itself, so a permit cannot exist before the
// journal proves the inject may have started.

import { AttemptBinding, JournalRecord, failClosed } from './types';
import { bindingFingerprint } from './projections';
import { ExpectedPoolLease } from './pool-lease';

export interface SubmitPermitFacts {
  commandId: string;
  admissionId: string;
  injectStartedSeq: number;
  injectStartedHash: string;
  bindingFingerprint: string;
  poolLeaseRef: string;
  poolFencingEpoch: number;
  validUntilMs: number;
}

export class SubmitPermit {
  readonly facts: Readonly<SubmitPermitFacts>;
  private consumed = false;

  constructor(facts: SubmitPermitFacts) {
    this.facts = Object.freeze({ ...facts });
  }

  get isConsumed(): boolean {
    return this.consumed;
  }

  /**
   * Spend the permit for exactly one submit of the exact binding.
   * The route must call this before performing any side effect.
   */
  consume(binding: AttemptBinding, nowMs: number): void {
    if (this.consumed) {
      failClosed('submit_permit_consumed', 'SubmitPermit is one-shot and already spent');
    }
    if (binding.commandId !== this.facts.commandId ||
        bindingFingerprint(binding) !== this.facts.bindingFingerprint) {
      failClosed('submit_permit_binding_mismatch', 'permit is for a different binding');
    }
    if (nowMs >= this.facts.validUntilMs) {
      failClosed('submit_permit_expired', 'permit expired before submit');
    }
    this.consumed = true;
  }
}

/**
 * Mint a permit from the durable inject_started record. Anything
 * other than that exact record for this command fails closed.
 */
export function mintSubmitPermit(input: {
  binding: AttemptBinding;
  admissionId: string;
  injectStarted: JournalRecord;
  expectedLease: ExpectedPoolLease;
  permissionValidUntilMs: number;
}): SubmitPermit {
  const { binding, injectStarted } = input;
  if (injectStarted.transition !== 'inject_started' ||
      injectStarted.commandId !== binding.commandId ||
      injectStarted.registrationId !== binding.registrationId) {
    failClosed(
      'submit_permit_requires_inject_started',
      'a SubmitPermit exists only after inject_started is durable',
    );
  }
  return new SubmitPermit({
    commandId: binding.commandId,
    admissionId: input.admissionId,
    injectStartedSeq: injectStarted.seq,
    injectStartedHash: injectStarted.hash,
    bindingFingerprint: bindingFingerprint(binding),
    poolLeaseRef: input.expectedLease.poolLeaseRef,
    poolFencingEpoch: input.expectedLease.fencingEpoch,
    validUntilMs: Math.min(
      input.permissionValidUntilMs, input.expectedLease.expiresAtMs,
    ),
  });
}
