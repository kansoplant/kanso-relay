import { randomBytes, createCipheriv, createDecipheriv, createHmac } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { DEFAULT_ENCRYPTION_KEY_ID } from '@kanso-relay/shared';

/** Injection token for the master-key hex string (64 hex chars). */
export const CRYPTO_MASTER_KEY = 'CRYPTO_MASTER_KEY';

/** AES-256-GCM parameters (specification §6.1, ADR-0005). */
export const GCM_NONCE_BYTES = 12;
export const GCM_TAG_BYTES = 16;

export interface EncryptedPayload {
  /** Auth tag (16 bytes) prepended to the ciphertext. */
  ciphertext: Buffer;
  nonce: Buffer;
  keyId: string;
}

/**
 * CryptoService — the ONLY module that touches the master key
 * (ARCHITECTURE.md §4.4).
 *
 * - AES-256-GCM, 32-byte master key from the environment (`MASTER_KEY`,
 *   64 hex chars) or the injected `CRYPTO_MASTER_KEY` token.
 * - Fresh random 12-byte nonce per encryption; `keyId` recorded per
 *   message so keys can rotate later (current key is always `v1`).
 * - Ciphertext layout: `authTag (16 bytes) || encrypted bytes`.
 * - Never logs plaintext, ciphertext, nonce or key material.
 *
 * Key rotation: this service only knows the current key. When rotation
 * lands, add a key registry (keyId -> key) here and keep decrypting old
 * `keyId`s until no message still uses them.
 */
@Injectable()
export class CryptoService {
  private readonly keyId: string = DEFAULT_ENCRYPTION_KEY_ID;
  private readonly masterKeyHex?: string;
  private cachedKey?: Buffer;

  /**
   * The key is resolved lazily (see `getKey()`): the constructor must
   * NOT throw when no key is configured, so the app can boot (e.g. for
   * `/health`) and non-crypto paths work without a key. Crypto
   * operations fail loudly on first use when the key is missing or
   * malformed — never silently, never with a fallback key.
   */
  constructor(
    @Optional() @Inject(CRYPTO_MASTER_KEY) masterKeyHex?: string,
  ) {
    this.masterKeyHex = masterKeyHex ?? process.env.MASTER_KEY;
  }

  /** Validates (once) and returns the 32-byte master key. */
  private getKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    const hex = this.masterKeyHex;
    if (!hex) {
      throw new Error(
        'MASTER_KEY is not set: set the MASTER_KEY environment variable ' +
          'to 64 hex characters (32 random bytes, e.g. `openssl rand -hex 32`).',
      );
    }
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new Error(
        'MASTER_KEY must be exactly 64 hex characters (32 bytes).',
      );
    }
    this.cachedKey = Buffer.from(hex, 'hex');
    return this.cachedKey;
  }

  /** Id of the key this service encrypts with (`v1` for now). */
  getKeyId(): string {
    return this.keyId;
  }

  /**
   * Keyed hash (HMAC-SHA256 hex) for opaque lookup values that must
   * not be dictionary-attackable from the database alone — e.g.
   * decision-card idempotency keys and chosen option ids, whose
   * plaintext must never sit in a state table. Domain separation is
   * the caller's job: pass a namespaced value.
   */
  hmacHex(value: string): string {
    return createHmac('sha256', this.getKey()).update(value, 'utf8').digest('hex');
  }

  /** Encrypt UTF-8 plaintext; returns ciphertext + fresh nonce + keyId. */
  encrypt(plaintext: string): EncryptedPayload {
    const nonce = randomBytes(GCM_NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.getKey(), nonce);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: Buffer.concat([tag, encrypted]),
      nonce,
      keyId: this.keyId,
    };
  }

  /**
   * Decrypt a payload produced by {@link encrypt}. Throws on a wrong
   * key, wrong/tampered nonce or ciphertext, or an unknown `keyId`.
   */
  decrypt(ciphertext: Buffer, nonce: Buffer, keyId: string): string {
    if (keyId !== this.keyId) {
      throw new Error(`Unknown encryption key id: ${keyId}`);
    }
    if (nonce.length !== GCM_NONCE_BYTES) {
      throw new Error('Invalid nonce length for AES-256-GCM.');
    }
    if (ciphertext.length < GCM_TAG_BYTES) {
      throw new Error('Ciphertext too short to contain an auth tag.');
    }
    const tag = ciphertext.subarray(0, GCM_TAG_BYTES);
    const encrypted = ciphertext.subarray(GCM_TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', this.getKey(), nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString('utf8');
  }
}
