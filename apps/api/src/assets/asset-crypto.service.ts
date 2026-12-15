import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export interface EncryptedAsset {
  ciphertext: Buffer;
  nonce: Buffer;
  keyId: string;
}

/** Separate asset key ring; storage adapters never receive key material. */
@Injectable()
export class AssetCryptoService {
  private readonly currentKeyId = process.env.ASSET_KEY_ID ?? 'asset-v1';

  private keyFor(keyId: string): Buffer {
    let hex: string | undefined;
    if (keyId === this.currentKeyId) hex = process.env.ASSET_MASTER_KEY;
    if (!hex && process.env.ASSET_PREVIOUS_KEYS) {
      try {
        const previous = JSON.parse(process.env.ASSET_PREVIOUS_KEYS) as Record<string, string>;
        hex = previous[keyId];
      } catch {
        throw new Error('ASSET_PREVIOUS_KEYS must be a JSON object of keyId to 64 hex chars');
      }
    }
    if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
      throw new Error(`asset encryption key ${keyId} is not configured as 64 hex chars`);
    }
    return Buffer.from(hex, 'hex');
  }

  encrypt(plaintext: Buffer): EncryptedAsset {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keyFor(this.currentKeyId), nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      ciphertext: Buffer.concat([cipher.getAuthTag(), encrypted]),
      nonce,
      keyId: this.currentKeyId,
    };
  }

  decrypt(ciphertext: Buffer, nonce: Buffer, keyId: string): Buffer {
    if (nonce.length !== 12 || ciphertext.length < 16) throw new Error('invalid encrypted asset');
    const decipher = createDecipheriv('aes-256-gcm', this.keyFor(keyId), nonce);
    decipher.setAuthTag(ciphertext.subarray(0, 16));
    return Buffer.concat([decipher.update(ciphertext.subarray(16)), decipher.final()]);
  }
}
