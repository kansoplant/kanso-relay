import {
  commandIdFor,
  validateConfirmRequest,
  validateDeferRequest,
  validateJournalAnchor,
  validateOutstandingCheckRequest,
} from './delivery-disposition.types';

const REG = '11111111-1111-4111-8111-111111111111';
const ATTEMPT = '22222222-2222-4222-8222-222222222222';
const LEASE = '33333333-3333-4333-8333-333333333333';
const HASH = 'a'.repeat(64);

/** ValidationError message rides in the HttpException response body. */
function throwsWith(fn: () => unknown, pattern: RegExp) {
  try {
    fn();
  } catch (err) {
    const body = (err as { getResponse(): { error: { message: string } } })
      .getResponse();
    expect(body.error.message).toMatch(pattern);
    return;
  }
  throw new Error('expected throw');
}

describe('Step E disposition contract types', () => {
  it('replicates the daemon deterministic command derivation v1', () => {
    // Vector produced by apps/local-node-daemon disposition.mjs
    // commandIdFor for the same inputs; identity must not change.
    expect(commandIdFor(REG, ATTEMPT)).toBe(
      'f9830857-d018-4101-916c-453d33744ac8',
    );
    expect(commandIdFor(REG, ATTEMPT)).toBe(commandIdFor(REG, ATTEMPT));
    expect(commandIdFor(REG, LEASE)).not.toBe(commandIdFor(REG, ATTEMPT));
  });

  it('defer requires provenNotSubmitted proof, not inject state', () => {
    const base = {
      commandId: commandIdFor(REG, ATTEMPT),
      registrationId: REG,
      claimLeaseId: LEASE,
      reason: 'busy',
      notBeforeMs: 1000,
    };
    throwsWith(() =>
      validateDeferRequest({ ...base, injectStarted: false }), /provenNotSubmitted/);
    throwsWith(() =>
      validateDeferRequest({ ...base, provenNotSubmitted: false }), /provenNotSubmitted/);
    expect(
      validateDeferRequest({
        ...base,
        provenNotSubmitted: true,
        proofOutcome: 'waiting_before_accept',
        reasonCode: 'thread_busy',
      }).proofOutcome,
    ).toBe('waiting_before_accept');
    throwsWith(() =>
      validateDeferRequest({
        ...base,
        provenNotSubmitted: true,
        proofOutcome: 'submitted', reasonCode: 'thread_busy',
      }), /proofOutcome/);
    throwsWith(() =>
      validateDeferRequest({
        ...base, provenNotSubmitted: true,
        outcome: 'waiting_before_accept', reasonCode: 'thread_busy',
      }), /proofOutcome/);
    throwsWith(() =>
      validateDeferRequest({
        ...base,
        reason: 'later',
        provenNotSubmitted: true, proofOutcome: 'waiting_before_accept',
        reasonCode: 'thread_busy',
      }), /reason/);
  });

  it('confirm disposition enum is closed and own-key only', () => {
    const base = {
      commandId: commandIdFor(REG, ATTEMPT),
      registrationId: REG,
      claimLeaseId: LEASE,
      reasonCode: 'admission_denied',
    };
    expect(
      validateConfirmRequest({ ...base, disposition: 'denied' }).disposition,
    ).toBe('denied');
    for (const bad of ['toString', 'delivered', 'in_doubt', 42]) {
      throwsWith(
        () => validateConfirmRequest({ ...base, disposition: bad }),
        /disposition/,
      );
    }
  });

  it('journal anchor requires seq >= 1 and a digest hash', () => {
    expect(
      validateJournalAnchor({ journalId: 'j-1', lastSeq: 1, lastHash: HASH }),
    ).toEqual({ journalId: 'j-1', lastSeq: 1, lastHash: HASH });
    throwsWith(
      () => validateJournalAnchor({ journalId: 'j-1', lastSeq: 0, lastHash: HASH }),
      /lastSeq/,
    );
    throwsWith(() =>
      validateJournalAnchor({ journalId: 'j-1', lastSeq: 1, lastHash: 'x' }), /lastHash/);
    throwsWith(() =>
      validateOutstandingCheckRequest({ registrationId: 'nope' }), /registrationId/);
  });
});
