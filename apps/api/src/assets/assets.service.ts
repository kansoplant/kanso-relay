import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ForbiddenException, HttpException, HttpStatus, Inject, Injectable,
  NotFoundException, PayloadTooLargeException, UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ASSET_LIMITS, AssetDto, CreateAssetUploadInput } from '@kanso-relay/shared';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { Agent } from '../database/entities/agent.entity';
import { assertAgentTenant } from '../identity/identity-tenant';
import { AssetCryptoService } from './asset-crypto.service';
import { ASSET_STORAGE, AssetStorageAdapter } from './asset-storage';
import { detectMime, mimeMatches } from './mime-detector';
import {
  AssetCleanupResult, cleanupExpiredAssets, deleteAssetChunks,
} from './asset-cleanup';

const PREFIX_BYTES = 1024 * 1024;
const ZIP_MARKERS = ['[Content_Types].xml', 'word/', 'xl/', 'ppt/'];

@Injectable()
export class AssetsService {
  private activeStreams = 0;
  private readonly maxStreams = Math.min(32, Math.max(1,
    Number(process.env.ASSET_MAX_CONCURRENT_STREAMS ?? 4) || 4));

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: AssetCryptoService,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorageAdapter,
  ) {}

  private repo() { return this.dataSource.getRepository(Asset); }
  private chunkKey(id: string, index: number) { return `uploads/${id}/${index}`; }
  private provisionalChunkKey(id: string, index: number) {
    return `uploads/${id}/provisional-${index}-${randomUUID()}`; }

  private acquireStream(): () => void {
    if (this.activeStreams >= this.maxStreams) {
      throw new HttpException('too many concurrent asset streams', HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeStreams += 1;
    let released = false;
    return () => {
      if (!released) { released = true; this.activeStreams -= 1; }
    };
  }

  async createUpload(ownerAgentId: string, input: CreateAssetUploadInput): Promise<AssetDto> {
    if (!input.filename?.trim() || input.filename.length > 255 || /[\0/\\]/.test(input.filename)) {
      throw new UnprocessableEntityException('filename is invalid');
    }
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(input.mimeType ?? '')) {
      throw new UnprocessableEntityException('mimeType is invalid');
    }
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1 ||
        input.sizeBytes > ASSET_LIMITS.maxFileBytes) {
      throw new UnprocessableEntityException(`sizeBytes must be 1..${ASSET_LIMITS.maxFileBytes}`);
    }
    if (!/^[0-9a-f]{64}$/i.test(input.sha256 ?? '')) {
      throw new UnprocessableEntityException('sha256 must be 64 hex chars');
    }
    const chunkSizeBytes = input.chunkSizeBytes ?? ASSET_LIMITS.defaultChunkBytes;
    if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes < ASSET_LIMITS.minChunkBytes ||
        chunkSizeBytes > ASSET_LIMITS.maxChunkBytes) {
      throw new UnprocessableEntityException('chunkSizeBytes is out of range');
    }
    const owner = await this.dataSource.getRepository(Agent).findOne({ where: { id: ownerAgentId } });
    const asset = await this.repo().save(this.repo().create({
      ownerAgentId,
      tenantId: owner?.tenantId,
      filename: input.filename,
      declaredMimeType: input.mimeType.toLowerCase(),
      detectedMimeType: null,
      sizeBytes: String(input.sizeBytes),
      sha256: input.sha256.toLowerCase(),
      status: AssetStatus.Uploading,
      chunkSizeBytes,
      totalChunks: Math.ceil(input.sizeBytes / chunkSizeBytes),
      receivedChunks: [],
      storageKey: null,
      encryptionKeyId: null,
      encryptionNonce: null,
      width: null,
      height: null,
      attachedAt: null,
      expiresAt: new Date(Date.now() + ASSET_LIMITS.unattachedTtlMs),
    }));
    return this.toDto(asset);
  }

  private async owned(ownerAgentId: string, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.ownerAgentId !== ownerAgentId) {
      throw new ForbiddenException('Asset is not owned by this agent');
    }
    const owner = await this.dataSource.getRepository(Agent).findOne({ where: { id: ownerAgentId } });
    if (owner) { try { assertAgentTenant(asset.tenantId, owner.tenantId); } catch { throw new NotFoundException('Asset not found'); } }
    return asset;
  }

  private expectedChunkBytes(asset: Asset, index: number): number {
    if (!Number.isSafeInteger(index) || index < 0 || index >= asset.totalChunks) {
      throw new UnprocessableEntityException('chunk index is out of range');
    }
    return index === asset.totalChunks - 1
      ? Number(asset.sizeBytes) - asset.chunkSizeBytes * index
      : asset.chunkSizeBytes;
  }

  async putChunk(ownerAgentId: string, id: string, index: number, bytes: Buffer): Promise<AssetDto> {
    return this.putChunkStream(ownerAgentId, id, index, Readable.from([bytes]), bytes.length);
  }

  async putChunkStream(
    ownerAgentId: string,
    id: string,
    index: number,
    input: AsyncIterable<Buffer>,
    contentLength?: number,
  ): Promise<AssetDto> {
    const asset = await this.owned(ownerAgentId, id);
    if (asset.status !== AssetStatus.Uploading) {
      throw new UnprocessableEntityException('asset is not uploading');
    }
    const expected = this.expectedChunkBytes(asset, index);
    if (contentLength !== undefined &&
        (!Number.isSafeInteger(contentLength) || contentLength !== expected)) {
      throw new PayloadTooLargeException(`chunk must be ${expected} bytes`);
    }
    const provisionalKey = this.provisionalChunkKey(id, index);
    let promoted = false;
    const release = this.acquireStream();
    try {
      const { header, cipher, authTag } = this.crypto.createChunkCipher(id, index);
      let received = 0;
      const encrypted = async function* (): AsyncGenerator<Buffer> {
        yield header;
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
      };
      await this.storage.putStream(provisionalKey, encrypted());
      // Promote only under complete()'s row lock/status gate, so a slow
      // stream cannot overwrite a verified ready chunk.
      return await this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(Asset);
        const locked = await repo.findOne({
          where: { id }, lock: { mode: 'pessimistic_write' },
        });
        if (!locked || locked.ownerAgentId !== ownerAgentId ||
            locked.status !== AssetStatus.Uploading) {
          throw new UnprocessableEntityException('asset is not uploading');
        }
        await this.storage.promote(provisionalKey, this.chunkKey(id, index));
        promoted = true;
        locked.receivedChunks = [...new Set([...locked.receivedChunks, index])]
          .sort((a, b) => a - b);
        return this.toDto(await repo.save(locked));
      });
    } finally {
      release();
      if (!promoted) await this.storage.delete(provisionalKey).catch(() => undefined);
    }
  }

  async complete(ownerAgentId: string, id: string): Promise<AssetDto> {
    const release = this.acquireStream();
    try {
      return await this.completeClaimed(ownerAgentId, id);
    } finally {
      release();
    }
  }

  private async completeClaimed(ownerAgentId: string, id: string): Promise<AssetDto> {
    const claimed = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(Asset);
      const asset = await repo.findOne({
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      if (!asset) throw new NotFoundException('Asset not found');
      if (asset.ownerAgentId !== ownerAgentId) {
        throw new ForbiddenException('Asset is not owned by this agent');
      }
      if (asset.status === AssetStatus.Ready) return asset;
      if (asset.status !== AssetStatus.Uploading) {
        throw new UnprocessableEntityException('asset cannot be completed');
      }
      if (asset.receivedChunks.length !== asset.totalChunks) {
        throw new UnprocessableEntityException('upload is incomplete');
      }
      asset.status = AssetStatus.Completing;
      return repo.save(asset);
    });
    if (claimed.status === AssetStatus.Ready) return this.toDto(claimed);

    try {
      const hash = createHash('sha256');
      const prefix: Buffer[] = [];
      let prefixBytes = 0;
      let total = 0;
      const markers = new Set<string>();
      let overlap = '';
      for (let index = 0; index < claimed.totalChunks; index += 1) {
        const encoded = await this.storage.get(this.chunkKey(id, index));
        const bytes = this.crypto.decryptChunk(encoded, id, index);
        if (bytes.length !== this.expectedChunkBytes(claimed, index)) {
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
      const detected = detectMime(Buffer.concat(prefix), claimed.filename, markers);
      const failure = total !== Number(claimed.sizeBytes)
        ? 'asset size mismatch'
        : hash.digest('hex') !== claimed.sha256
          ? 'asset sha256 mismatch'
          : !detected || !mimeMatches(claimed.declaredMimeType, detected.mimeType)
            ? 'asset MIME type does not match file content'
            : null;
      if (failure || !detected) {
        await deleteAssetChunks(this.storage, claimed);
        claimed.status = AssetStatus.Failed;
        claimed.receivedChunks = [];
        claimed.storageKey = null;
        await this.repo().save(claimed);
        throw new UnprocessableEntityException(failure ?? 'asset verification failed');
      }
      claimed.detectedMimeType = detected.mimeType;
      claimed.width = detected.width ?? null;
      claimed.height = detected.height ?? null;
      claimed.storageKey = `uploads/${id}`;
      claimed.encryptionKeyId = null;
      claimed.encryptionNonce = null;
      claimed.status = AssetStatus.Ready;
      return this.toDto(await this.repo().save(claimed));
    } catch (error) {
      if (claimed.status === AssetStatus.Completing) {
        claimed.status = AssetStatus.Failed;
        claimed.receivedChunks = [];
        claimed.storageKey = null;
        await deleteAssetChunks(this.storage, claimed).catch(() => undefined);
        await this.repo().save(claimed).catch(() => undefined);
      }
      throw error;
    }
  }

  async getMetadata(agentId: string, id: string): Promise<AssetDto> {
    return this.toDto(await this.authorised(agentId, id));
  }

  async downloadStream(
    agentId: string,
    id: string,
  ): Promise<{ asset: Asset; stream: Readable }> {
    const asset = await this.authorised(agentId, id);
    if (asset.status !== AssetStatus.Ready || !asset.storageKey) {
      throw new UnprocessableEntityException('asset is not ready');
    }
    const release = this.acquireStream();
    const chunks = async function* (
      service: AssetsService,
    ): AsyncGenerator<Buffer> {
      try {
        for (let index = 0; index < asset.totalChunks; index += 1) {
          const encoded = await service.storage.get(service.chunkKey(id, index));
          const bytes = service.crypto.decryptChunk(encoded, id, index);
          if (bytes.length !== service.expectedChunkBytes(asset, index)) {
            throw new Error('asset chunk size mismatch');
          }
          yield bytes;
        }
      } finally {
        release();
      }
    };
    return { asset, stream: Readable.from(chunks(this)) };
  }

  private async authorised(agentId: string, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.ownerAgentId === agentId) return asset;
    const links = await this.dataSource.getRepository(MessageAsset).find({ where: { assetId: id } });
    for (const link of links) {
      const message = await this.dataSource.getRepository(Message)
        .findOne({ where: { id: link.messageId } });
      if (!message) continue;
      const member = await this.dataSource.getRepository(ThreadMember).findOne({
        where: { threadId: message.threadId, agentId },
      });
      if (member) return asset;
    }
    throw new ForbiddenException('Agent cannot access this asset');
  }

  async cleanupExpired(now = new Date()): Promise<AssetCleanupResult> {
    return cleanupExpiredAssets(this.dataSource, this.storage, now);
  }

  async expireUnattached(now = new Date()): Promise<number> {
    return (await this.cleanupExpired(now)).expiredAssets;
  }

  toDto(asset: Asset): AssetDto {
    return {
      id: asset.id,
      ownerAgentId: asset.ownerAgentId,
      filename: asset.filename,
      mimeType: asset.declaredMimeType,
      detectedMimeType: asset.detectedMimeType,
      sizeBytes: Number(asset.sizeBytes),
      sha256: asset.sha256,
      status: asset.status,
      chunkSizeBytes: asset.chunkSizeBytes,
      totalChunks: asset.totalChunks,
      receivedChunks: asset.receivedChunks,
      width: asset.width,
      height: asset.height,
      attachedAt: asset.attachedAt?.toISOString() ?? null,
      expiresAt: asset.expiresAt?.toISOString() ?? null,
      createdAt: asset.createdAt.toISOString(),
      updatedAt: asset.updatedAt.toISOString(),
    };
  }
}
