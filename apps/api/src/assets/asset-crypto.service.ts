import {
  CipherGCM, createCipheriv, createDecipheriv, randomBytes,
} from 'node:crypto';
import { Injectable } from '@nestjs/common';

const CHUNK_MAGIC = Buffer.from('KAC1', 'ascii');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface ChunkCipher {
  header: Buffer;
  cipher: CipherGCM;
  authTag(): Buffer;
}

/**
 * Separate asset key ring; storage adapters never receive key material.
 * Every uploaded chunk is encrypted before it reaches storage. The stored
 * chunk is self-describing so key rotation can decrypt older chunks:
 * magic | key-id length | key id | nonce | ciphertext | GCM tag.
 * Asset id and chunk index are authenticated additional data, preventing a
 * stored chunk from being replayed into another asset or position.
 */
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

  private aad(assetId: string, index: number): Buffer {
    return Buffer.from(`kanso-relay:asset-chunk:v1:${assetId}:${index}`, 'utf8');
  }

  createChunkCipher(assetId: string, index: number): ChunkCipher {
    const keyId = Buffer.from(this.currentKeyId, 'utf8');
    if (keyId.length < 1 || keyId.length > 64) {
      throw new Error('ASSET_KEY_ID must be 1..64 UTF-8 bytes');
    }
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.keyFor(this.currentKeyId), nonce);
    cipher.setAAD(this.aad(assetId, index));
    return {
      header: Buffer.concat([CHUNK_MAGIC, Buffer.from([keyId.length]), keyId, nonce]),
      cipher,
      authTag: () => cipher.getAuthTag(),
    };
  }

  encryptChunk(plaintext: Buffer, assetId: string, index: number): Buffer {
    const { header, cipher, authTag } = this.createChunkCipher(assetId, index);
    return Buffer.concat([header, cipher.update(plaintext), cipher.final(), authTag()]);
  }

  decryptChunk(encoded: Buffer, assetId: string, index: number): Buffer {
    const fixedBytes = CHUNK_MAGIC.length + 1;
    if (encoded.length < fixedBytes + 1 + NONCE_BYTES + TAG_BYTES ||
        !encoded.subarray(0, CHUNK_MAGIC.length).equals(CHUNK_MAGIC)) {
      throw new Error('invalid encrypted asset chunk');
    }
    const keyIdLength = encoded[CHUNK_MAGIC.length];
    const nonceStart = fixedBytes + keyIdLength;
    const ciphertextStart = nonceStart + NONCE_BYTES;
    if (keyIdLength < 1 || keyIdLength > 64 || encoded.length < ciphertextStart + TAG_BYTES) {
      throw new Error('invalid encrypted asset chunk');
    }
    const keyId = encoded.subarray(fixedBytes, nonceStart).toString('utf8');
    const nonce = encoded.subarray(nonceStart, ciphertextStart);
    const tag = encoded.subarray(encoded.length - TAG_BYTES);
    const ciphertext = encoded.subarray(ciphertextStart, encoded.length - TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', this.keyFor(keyId), nonce);
    decipher.setAAD(this.aad(assetId, index));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
}
