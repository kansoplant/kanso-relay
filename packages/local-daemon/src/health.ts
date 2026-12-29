// Redacted health (spec 9): liveness is not readiness, and health carries
// counts and reason codes only -- never message content, tokens, absolute
// paths, account identifiers, full thread ids or payload digests.

import { Registration } from './registration';
import { Journal } from './journal';
import {
  deriveAttempts, isAwaitingCanonicalSettlement, isClosed, isInDoubt,
} from './attempt-machine';
import { PoolLeaseVerdict } from './pool-lease';

export interface RedactedHealth {
  ready: boolean;
  reasonCodes: string[];
  routeKind: string;
  registrationGeneration: number;
  providerVersionPinMatches: boolean;
  poolLeaseVerdict: PoolLeaseVerdict | 'not_checked';
  journalBytes: number;
  journalRecords: number;
  attemptsOpen: number;
  attemptsInDoubt: number;
  /** Disposition recorded but not canonically confirmed/settled yet. */
  attemptsAwaitingCanonical: number;
  oldestInDoubtAgeMs: number | null;
  tornTailBytes: number;
}

export function redactedHealth(input: {
  registration: Registration;
  journal: Journal;
  poolLeaseVerdict: PoolLeaseVerdict | 'not_checked';
  observedProviderVersionPin: string | null;
  nowMs: number;
}): RedactedHealth {
  const attempts = [...deriveAttempts([...input.journal.allRecords]).values()];
  const inDoubt = attempts.filter(isInDoubt);
  const pinMatches =
    input.observedProviderVersionPin === input.registration.providerVersionPin;
  const reasonCodes: string[] = [];
  if (!input.registration.enabled) reasonCodes.push('registration_disabled');
  if (!pinMatches) reasonCodes.push('provider_version_pin_mismatch');
  if (input.poolLeaseVerdict !== 'ok') {
    reasonCodes.push(`pool_lease_${input.poolLeaseVerdict}`);
  }
  if (inDoubt.length > 0) reasonCodes.push('lane_blocked_in_doubt');
  const awaitingCanonical = attempts.filter(isAwaitingCanonicalSettlement);
  if (awaitingCanonical.length > 0) {
    reasonCodes.push('canonical_confirmation_pending');
  }
  if (input.journal.recovery.tornTailBytes > 0) reasonCodes.push('journal_torn_tail');
  return {
    ready: reasonCodes.length === 0,
    reasonCodes,
    routeKind: input.registration.routeKind,
    registrationGeneration: input.registration.registrationGeneration,
    providerVersionPinMatches: pinMatches,
    poolLeaseVerdict: input.poolLeaseVerdict,
    journalBytes: input.journal.byteSize,
    journalRecords: input.journal.allRecords.length,
    attemptsOpen: attempts.filter((a) => !isClosed(a)).length,
    attemptsInDoubt: inDoubt.length,
    attemptsAwaitingCanonical: awaitingCanonical.length,
    oldestInDoubtAgeMs: inDoubt.length === 0
      ? null
      : input.nowMs - Math.min(...inDoubt.map((a) => a.firstTsMs)),
    tornTailBytes: input.journal.recovery.tornTailBytes,
  };
}
