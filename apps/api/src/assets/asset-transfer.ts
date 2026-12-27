/**
 * Asset transfer helpers split out of AssetsService (ES-21, plan
 * human-chat Lát 1): stream-slot limiting, chunk sizing, encrypted
 * chunk upload/download generators and complete-time verification.
 * Behaviour is unchanged from the pre-split service.
 */
import { createHash } from 'node:crypto';
import {
  HttpException, HttpStatus, PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Asset } from '../database/entities/asset.entity';
import type { AssetCryptoService } from './asset-crypto.service';
import type { AssetStorageAdapter } from './asset-storage';
import { detectMime, mimeMatches } from './mime-detector';

const PREFIX_BYTES = 1024 * 1024;
const ZIP_MARKERS = ['[Content_Types].xml', 'word/', 'xl/', 'ppt/'];

export class AssetStreamLimiter {
  private active = 0;
  private readonly max = Math.min(32, Math.max(1,
    Number(process.env.ASSET_MAX_CONCURRENT_STREAMS ?? 4) || 4));

  acquire(): () => void {
    if (this.active >= this.max) {
      throw new HttpException('too many concurrent asset streams', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.active += 1;
    let released = false;
    return () => {
      if (!released) { released = true; this.active -= 1; }
    };
  }
}

export function chunkKey(id: string, index: number): string {
  return `uploads/${id}/${index}`;
}

export function expectedChunkBytes(asset: Asset, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0 || index >= asset.totalChunks) {
    throw new UnprocessableEntityException('chunk index is out of range');
  }
  return index === asset.totalChunks - 1
    ? Number(asset.sizeBytes) - asset.chunkSizeBytes * index
    : asset.chunkSizeBytes;
}

/** Encrypt one uploaded chunk stream, enforcing the exact byte count. */
export async function* encryptChunkStream(
  crypto: AssetCryptoService,
  id: string,
  index: number,
  input: AsyncIterable<Buffer>,
  expected: number,
): AsyncGenerator<Buffer> {
  const { header, cipher, authTag } = crypto.createChunkCipher(id, index);
  yield header;
  let received = 0;
  for await (const part of input) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
    received += bytes.length;
    if (received > expected) {
      throw new PayloadTooLargeException(`chunk must be ${expected} bytes`);
    }
    const ciphertext = cipher.update(bytes);
    if (ciphertext.length) yield ciphertext;
  }
  if (received !== expected) {
    throw new UnprocessableEntityException(`chunk must be ${expected} bytes`);
  }
  const final = cipher.final();
  if (final.length) yield final;
  yield authTag();
}

/** Decrypt stored chunks in order for download. */
export async function* decryptAssetStream(
  storage: AssetStorageAdapter,
  crypto: AssetCryptoService,
  asset: Asset,
  release: () => void,
): AsyncGenerator<Buffer> {
  try {
    for (let index = 0; index < asset.totalChunks; index += 1) {
      const encoded = await storage.get(chunkKey(asset.id, index));
      const bytes = crypto.decryptChunk(encoded, asset.id, index);
      if (bytes.length !== expectedChunkBytes(asset, index)) {
        throw new Error('asset chunk size mismatch');
      }
      yield bytes;
    }
  } finally {
    release();
  }
}

export interface VerifiedAsset {
  mimeType: string;
  width: number | null;
  height: number | null;
}

/**
 * Re-read and verify every chunk (size, sha256, real MIME type).
 * Returns the detected type, or throws the same 422 the service
 * raised before the split.
 */
export async function verifyAssetChunks(
  storage: AssetStorageAdapter,
  crypto: AssetCryptoService,
  asset: Asset,
): Promise<VerifiedAsset> {
  const hash = createHash('sha256');
  const prefix: Buffer[] = [];
  let prefixBytes = 0;
  let total = 0;
  const markers = new Set<string>();
  let overlap = '';
  for (let index = 0; index < asset.totalChunks; index += 1) {
    const encoded = await storage.get(chunkKey(asset.id, index));
    const bytes = crypto.decryptChunk(encoded, asset.id, index);
    if (bytes.length !== expectedChunkBytes(asset, index)) {
      throw new UnprocessableEntityException('asset chunk size mismatch');
    }
    total += bytes.length;
    hash.update(bytes);
    if (prefixBytes < PREFIX_BYTES) {
      const part = bytes.subarray(0, PREFIX_BYTES - prefixBytes);
      prefix.push(Buffer.from(part));
      prefixBytes += part.length;
    }
    const searchable = overlap + bytes.toString('latin1');
    for (const marker of ZIP_MARKERS) {
      if (searchable.includes(marker)) markers.add(marker);
    }
    overlap = searchable.slice(-32);
  }
  const detected = detectMime(Buffer.concat(prefix), asset.filename, markers);
  const failure = total !== Number(asset.sizeBytes)
    ? 'asset size mismatch'
    : hash.digest('hex') !== asset.sha256
      ? 'asset sha256 mismatch'
      : !detected || !mimeMatches(asset.declaredMimeType, detected.mimeType)
        ? 'asset MIME type does not match file content'
        : null;
  if (failure || !detected) {
    throw new UnprocessableEntityException(failure ?? 'asset verification failed');
  }
  return {
    mimeType: detected.mimeType,
    width: detected.width ?? null,
    height: detected.height ?? null,
  };
}
