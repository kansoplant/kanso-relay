import { ValidationError } from '../common/errors';
import {
  parseRegistrationCreate,
  registrationRequestHash,
} from './delivery-registration-create';

const BASE = {
  nodeId: '00000000-0000-4000-8000-0000000000aa',
  recipientAgentId: '00000000-0000-4000-8000-0000000000bb',
  providerKind: 'codex',
  providerSessionRef: 'sess-opaque-1',
  providerThreadRef: 'thread-opaque-1',
  accountHomeIdentity: 'home-opaque-1',
};

describe('registration launchId parsing/hash (ADR-0048)', () => {
  it('absent/null launchId is the legacy request', () => {
    expect(parseRegistrationCreate({ ...BASE }).launchId).toBeNull();
    expect(
      parseRegistrationCreate({ ...BASE, launchId: null }).launchId,
    ).toBeNull();
  });

  it('launchId must be a UUID and is normalised to lowercase', () => {
    const upper = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    expect(
      parseRegistrationCreate({ ...BASE, launchId: upper }).launchId,
    ).toBe(upper.toLowerCase());
    expect(() =>
      parseRegistrationCreate({ ...BASE, launchId: 'not-a-uuid' }),
    ).toThrow(ValidationError);
    expect(() =>
      parseRegistrationCreate({ ...BASE, launchId: 42 }),
    ).toThrow(ValidationError);
  });

  it('omitted providerThreadRef hashes identically to explicit null', () => {
    const withoutThread: Record<string, unknown> = { ...BASE };
    delete withoutThread.providerThreadRef;
    expect(parseRegistrationCreate(withoutThread).requestHash).toBe(
      parseRegistrationCreate({ ...BASE, providerThreadRef: null })
        .requestHash,
    );
  });

  it('any payload field change changes the request hash', () => {
    const base = registrationRequestHash(BASE);
    for (const changed of [
      { ...BASE, providerKind: 'claude' },
      { ...BASE, providerSessionRef: 'sess-opaque-2' },
      { ...BASE, providerThreadRef: 'thread-opaque-2' },
      { ...BASE, providerThreadRef: null },
      { ...BASE, accountHomeIdentity: 'home-opaque-2' },
    ]) {
      expect(registrationRequestHash(changed)).not.toBe(base);
    }
    expect(registrationRequestHash({ ...BASE })).toBe(base);
  });
});
