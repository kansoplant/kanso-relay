import { randomBytes } from 'node:crypto';
import { CryptoService } from './crypto.service';
import { DEFAULT_ENCRYPTION_KEY_ID } from '@kanso-relay/shared';

function testKeyHex(): string {
  // Generated fresh per test run; never a real key, never committed.
  return randomBytes(32).toString('hex');
}

describe('CryptoService', () => {
  it('encrypt/decrypt round-trips plaintext (incl. unicode)', () => {
    const service = new CryptoService(testKeyHex());
    const text = 'Chào Peter, bản nháp bài đăng đã xong. 🌱';
    const payload = service.encrypt(text);
    expect(service.decrypt(payload.ciphertext, payload.nonce, payload.keyId)).toBe(text);
  });

  it('uses a fresh random nonce per encryption', () => {
    const service = new CryptoService(testKeyHex());
    const a = service.encrypt('same text');
    const b = service.encrypt('same text');
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect(service.decrypt(a.ciphertext, a.nonce, a.keyId)).toBe('same text');
    expect(service.decrypt(b.ciphertext, b.nonce, b.keyId)).toBe('same text');
  });

  it('records the default key id on every payload', () => {
    const service = new CryptoService(testKeyHex());
    expect(service.getKeyId()).toBe(DEFAULT_ENCRYPTION_KEY_ID);
    expect(service.encrypt('x').keyId).toBe(DEFAULT_ENCRYPTION_KEY_ID);
  });

  it('cannot decrypt with a different key', () => {
    const a = new CryptoService(testKeyHex());
    const b = new CryptoService(testKeyHex());
    const payload = a.encrypt('secret');
    expect(() => b.decrypt(payload.ciphertext, payload.nonce, payload.keyId)).toThrow();
  });

  it('cannot decrypt a tampered ciphertext or nonce', () => {
    const service = new CryptoService(testKeyHex());
    const payload = service.encrypt('secret');
    const tamperedCipher = Buffer.from(payload.ciphertext);
    tamperedCipher[tamperedCipher.length - 1] ^= 0xff;
    expect(() =>
      service.decrypt(tamperedCipher, payload.nonce, payload.keyId),
    ).toThrow();
    const tamperedNonce = Buffer.from(payload.nonce);
    tamperedNonce[0] ^= 0xff;
    expect(() =>
      service.decrypt(payload.ciphertext, tamperedNonce, payload.keyId),
    ).toThrow();
  });

  it('rejects an unknown key id', () => {
    const service = new CryptoService(testKeyHex());
    const payload = service.encrypt('secret');
    expect(() =>
      service.decrypt(payload.ciphertext, payload.nonce, 'v99'),
    ).toThrow(/Unknown encryption key id/);
  });

  it('throws when no master key is configured', () => {
    const prev = process.env.MASTER_KEY;
    delete process.env.MASTER_KEY;
    try {
      // Construction must NOT throw (lazy key resolution, so the app
      // can boot without a key); the first crypto operation throws.
      const service = new CryptoService(undefined);
      expect(() => service.encrypt('secret')).toThrow(/MASTER_KEY is not set/);
    } finally {
      if (prev !== undefined) process.env.MASTER_KEY = prev;
    }
  });

  it('throws on a malformed master key', () => {
    expect(() => new CryptoService('too-short').encrypt('x')).toThrow(
      /64 hex characters/,
    );
    expect(() => new CryptoService('zz'.repeat(32)).encrypt('x')).toThrow(
      /64 hex characters/,
    );
  });
});
