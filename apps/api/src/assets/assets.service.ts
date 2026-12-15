import { createHash } from 'node:crypto';
import {
  ForbiddenException, Inject, Injectable, NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, LessThanOrEqual } from 'typeorm';
import { ASSET_LIMITS, AssetDto, CreateAssetUploadInput } from '@kanso-relay/shared';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { AssetCryptoService } from './asset-crypto.service';
import { ASSET_STORAGE, AssetStorageAdapter } from './asset-storage';
import { detectMime, mimeMatches } from './mime-detector';

@Injectable()
export class AssetsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: AssetCryptoService,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorageAdapter,
  ) {}

  private repo() { return this.dataSource.getRepository(Asset); }
  private chunkKey(id: string, index: number) { return `uploads/${id}/${index}`; }
  private blobKey(id: string) { return `blobs/${id}`; }

  async createUpload(ownerAgentId: string, input: CreateAssetUploadInput): Promise<AssetDto> {
    if (!input.filename?.trim() || input.filename.length > 255 || /[\0/\\]/.test(input.filename)) {
      throw new UnprocessableEntityException('filename is invalid');
    }
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(input.mimeType ?? '')) {
      throw new UnprocessableEntityException('mimeType is invalid');
    }
    if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 1 || input.sizeBytes > ASSET_LIMITS.maxFileBytes) {
      throw new UnprocessableEntityException(`sizeBytes must be 1..${ASSET_LIMITS.maxFileBytes}`);
    }
    if (!/^[0-9a-f]{64}$/i.test(input.sha256 ?? '')) {
      throw new UnprocessableEntityException('sha256 must be 64 hex chars');
    }
    const chunkSizeBytes = input.chunkSizeBytes ?? ASSET_LIMITS.defaultChunkBytes;
    if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes < ASSET_LIMITS.minChunkBytes || chunkSizeBytes > ASSET_LIMITS.maxChunkBytes) {
      throw new UnprocessableEntityException('chunkSizeBytes is out of range');
    }
    const asset = await this.repo().save(this.repo().create({
      ownerAgentId,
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
    if (asset.ownerAgentId !== ownerAgentId) throw new ForbiddenException('Asset is not owned by this agent');
    return asset;
  }

  async putChunk(ownerAgentId: string, id: string, index: number, bytes: Buffer): Promise<AssetDto> {
    const asset = await this.owned(ownerAgentId, id);
    if (asset.status !== AssetStatus.Uploading) throw new UnprocessableEntityException('asset is not uploading');
    if (!Number.isSafeInteger(index) || index < 0 || index >= asset.totalChunks) {
      throw new UnprocessableEntityException('chunk index is out of range');
    }
    const size = Number(asset.sizeBytes);
    const expected = index === asset.totalChunks - 1
      ? size - asset.chunkSizeBytes * index
      : asset.chunkSizeBytes;
    if (bytes.length !== expected) throw new UnprocessableEntityException(`chunk must be ${expected} bytes`);
    await this.storage.put(this.chunkKey(id, index), bytes);
    asset.receivedChunks = [...new Set([...asset.receivedChunks, index])].sort((a, b) => a - b);
    return this.toDto(await this.repo().save(asset));
  }

  async complete(ownerAgentId: string, id: string): Promise<AssetDto> {
    const asset = await this.owned(ownerAgentId, id);
    if (asset.status === AssetStatus.Ready) return this.toDto(asset);
    if (asset.status !== AssetStatus.Uploading) throw new UnprocessableEntityException('asset cannot be completed');
    if (asset.receivedChunks.length !== asset.totalChunks) {
      throw new UnprocessableEntityException('upload is incomplete');
    }
    const chunks: Buffer[] = [];
    for (let index = 0; index < asset.totalChunks; index += 1) {
      chunks.push(await this.storage.get(this.chunkKey(id, index)));
    }
    const bytes = Buffer.concat(chunks);
    const fail = async (message: string): Promise<never> => {
      asset.status = AssetStatus.Failed;
      await this.repo().save(asset);
      throw new UnprocessableEntityException(message);
    };
    if (bytes.length !== Number(asset.sizeBytes)) return fail('asset size mismatch');
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256) return fail('asset sha256 mismatch');
    const detected = detectMime(bytes, asset.filename);
    if (!detected || !mimeMatches(asset.declaredMimeType, detected.mimeType)) {
      return fail('asset MIME type does not match file content');
    }
    const encrypted = this.crypto.encrypt(bytes);
    asset.storageKey = this.blobKey(id);
    await this.storage.put(asset.storageKey, encrypted.ciphertext);
    asset.detectedMimeType = detected.mimeType;
    asset.width = detected.width ?? null;
    asset.height = detected.height ?? null;
    asset.encryptionKeyId = encrypted.keyId;
    asset.encryptionNonce = encrypted.nonce;
    asset.status = AssetStatus.Ready;
    const saved = await this.repo().save(asset);
    await Promise.all(chunks.map((_, index) => this.storage.delete(this.chunkKey(id, index))));
    return this.toDto(saved);
  }

  async getMetadata(agentId: string, id: string): Promise<AssetDto> {
    return this.toDto(await this.authorised(agentId, id));
  }

  async download(agentId: string, id: string): Promise<{ asset: Asset; bytes: Buffer }> {
    const asset = await this.authorised(agentId, id);
    if (asset.status !== AssetStatus.Ready || !asset.storageKey || !asset.encryptionNonce || !asset.encryptionKeyId) {
      throw new UnprocessableEntityException('asset is not ready');
    }
    const ciphertext = await this.storage.get(asset.storageKey);
    return { asset, bytes: this.crypto.decrypt(ciphertext, asset.encryptionNonce, asset.encryptionKeyId) };
  }

  private async authorised(agentId: string, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.ownerAgentId === agentId) return asset;
    const links = await this.dataSource.getRepository(MessageAsset).find({ where: { assetId: id } });
    for (const link of links) {
      const message = await this.dataSource.getRepository(Message).findOne({ where: { id: link.messageId } });
      if (!message) continue;
      const member = await this.dataSource.getRepository(ThreadMember).findOne({
        where: { threadId: message.threadId, agentId },
      });
      if (member) return asset;
    }
    throw new ForbiddenException('Agent cannot access this asset');
  }

  async expireUnattached(now = new Date()): Promise<number> {
    const rows = await this.repo().find({
      where: { attachedAt: null as never, expiresAt: LessThanOrEqual(now) },
    });
    let expired = 0;
    for (const asset of rows) {
      if (asset.status === AssetStatus.Expired) continue;
      if (asset.storageKey) await this.storage.delete(asset.storageKey);
      await Promise.all(Array.from({ length: asset.totalChunks }, (_, index) =>
        this.storage.delete(this.chunkKey(asset.id, index))));
      asset.status = AssetStatus.Expired;
      asset.storageKey = null;
      await this.repo().save(asset);
      expired += 1;
    }
    return expired;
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
