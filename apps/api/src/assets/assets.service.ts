import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ForbiddenException, Inject, Injectable, NotFoundException,
  PayloadTooLargeException, UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ASSET_LIMITS, AssetDto, CreateAssetUploadInput } from '@kanso-relay/shared';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { Agent } from '../database/entities/agent.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { assertAgentTenant } from '../identity/identity-tenant';
import type { HumanPrincipal } from '../identity/human-principal';
import { AssetCryptoService } from './asset-crypto.service';
import { ASSET_STORAGE, AssetStorageAdapter } from './asset-storage';
import { toAssetDto, validateUploadInput } from './asset-dto';
import { AssetCleanupResult, cleanupExpiredAssets, deleteAssetChunks } from './asset-cleanup';
import { AssetOwnerRef, assetOwnedBy } from './asset-owner';
import {
  AssetStreamLimiter, chunkKey, decryptAssetStream, encryptChunkStream,
  expectedChunkBytes, verifyAssetChunks,
} from './asset-transfer';

/**
 * AssetsService — encrypted chunked uploads owned by an agent or a
 * human principal (ADR-0033). Transfer/verification mechanics live in
 * asset-transfer.ts (ES-21 split); this service owns ownership,
 * tenant and thread-participant authorization.
 */
@Injectable()
export class AssetsService {
  private readonly streams = new AssetStreamLimiter();

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: AssetCryptoService,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorageAdapter,
  ) {}

  private repo() { return this.dataSource.getRepository(Asset); }

  private humanRef(principal: HumanPrincipal): AssetOwnerRef {
    return { kind: 'human', userId: principal.userId,
      organizationId: principal.organizationId, displayName: principal.displayName };
  }

  async createUpload(ownerAgentId: string, input: CreateAssetUploadInput): Promise<AssetDto> {
    return this.createUploadFor({ kind: 'agent', agentId: ownerAgentId }, input);
  }

  async createHumanUpload(
    principal: HumanPrincipal,
    input: CreateAssetUploadInput,
  ): Promise<AssetDto> {
    if (principal.role === 'monitor') {
      throw new ForbiddenException('Monitor role cannot upload assets');
    }
    return this.createUploadFor(this.humanRef(principal), input);
  }

  private async createUploadFor(
    owner: AssetOwnerRef,
    input: CreateAssetUploadInput,
  ): Promise<AssetDto> {
    const chunkSizeBytes = validateUploadInput(input);
    let tenantId: string;
    if (owner.kind === 'agent') {
      const agent = await this.dataSource.getRepository(Agent)
        .findOne({ where: { id: owner.agentId } });
      if (!agent) throw new NotFoundException('Agent not found');
      tenantId = agent.tenantId;
    } else {
      // Re-check live membership: a locked/removed/monitor human must
      // not start an upload even with a still-valid session cookie.
      const member = await this.dataSource.getRepository(OrganizationMember)
        .findOne({ where: { organizationId: owner.organizationId, userId: owner.userId } });
      if (!member || member.status !== 'active' || member.role === 'monitor') {
        throw new ForbiddenException('Human cannot upload assets');
      }
      tenantId = owner.organizationId;
    }
    const asset = await this.repo().save(this.repo().create({
      ownerPrincipalKind: owner.kind,
      ownerAgentId: owner.kind === 'agent' ? owner.agentId : null,
      ownerHumanUserId: owner.kind === 'human' ? owner.userId : null,
      ownerDisplayName: owner.kind === 'human' ? owner.displayName : null,
      tenantId,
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

  private async owned(owner: AssetOwnerRef, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (!assetOwnedBy(asset, owner)) {
      // Human cross-tenant/foreign assets are a non-disclosing 404.
      if (owner.kind === 'human') throw new NotFoundException('Asset not found');
      throw new ForbiddenException('Asset is not owned by this agent');
    }
    if (owner.kind === 'agent') {
      const agent = await this.dataSource.getRepository(Agent)
        .findOne({ where: { id: owner.agentId } });
      if (agent) {
        try { assertAgentTenant(asset.tenantId, agent.tenantId); }
        catch { throw new NotFoundException('Asset not found'); }
      }
    }
    return asset;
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
    return this.putChunkFor({ kind: 'agent', agentId: ownerAgentId }, id, index, input, contentLength);
  }

  async putHumanChunkStream(
    principal: HumanPrincipal,
    id: string,
    index: number,
    input: AsyncIterable<Buffer>,
    contentLength?: number,
  ): Promise<AssetDto> {
    return this.putChunkFor(this.humanRef(principal), id, index, input, contentLength);
  }

  private async putChunkFor(
    owner: AssetOwnerRef,
    id: string,
    index: number,
    input: AsyncIterable<Buffer>,
    contentLength?: number,
  ): Promise<AssetDto> {
    const asset = await this.owned(owner, id);
    if (asset.status !== AssetStatus.Uploading) {
      throw new UnprocessableEntityException('asset is not uploading');
    }
    const expected = expectedChunkBytes(asset, index);
    if (contentLength !== undefined &&
        (!Number.isSafeInteger(contentLength) || contentLength !== expected)) {
      throw new PayloadTooLargeException(`chunk must be ${expected} bytes`);
    }
    const provisionalKey = `uploads/${id}/provisional-${index}-${randomUUID()}`;
    let promoted = false;
    const release = this.streams.acquire();
    try {
      await this.storage.putStream(
        provisionalKey,
        encryptChunkStream(this.crypto, id, index, input, expected),
      );
      // Promote only under complete()'s row lock/status gate, so a slow
      // stream cannot overwrite a verified ready chunk.
      return await this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(Asset);
        const locked = await repo.findOne({
          where: { id }, lock: { mode: 'pessimistic_write' },
        });
        if (!locked || !assetOwnedBy(locked, owner) ||
            locked.status !== AssetStatus.Uploading) {
          throw new UnprocessableEntityException('asset is not uploading');
        }
        await this.storage.promote(provisionalKey, chunkKey(id, index));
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
    return this.completeFor({ kind: 'agent', agentId: ownerAgentId }, id);
  }

  async completeHuman(principal: HumanPrincipal, id: string): Promise<AssetDto> {
    return this.completeFor(this.humanRef(principal), id);
  }

  private async completeFor(owner: AssetOwnerRef, id: string): Promise<AssetDto> {
    const release = this.streams.acquire();
    try {
      const claimed = await this.dataSource.transaction(async (manager) => {
        const repo = manager.getRepository(Asset);
        const asset = await repo.findOne({
          where: { id }, lock: { mode: 'pessimistic_write' },
        });
        if (!asset) throw new NotFoundException('Asset not found');
        if (!assetOwnedBy(asset, owner)) {
          if (owner.kind === 'human') throw new NotFoundException('Asset not found');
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
        const verified = await verifyAssetChunks(this.storage, this.crypto, claimed);
        claimed.detectedMimeType = verified.mimeType;
        claimed.width = verified.width;
        claimed.height = verified.height;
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
    } finally {
      release();
    }
  }

  async getMetadata(agentId: string, id: string): Promise<AssetDto> {
    return this.toDto(await this.authorisedAgent(agentId, id));
  }

  async getHumanMetadata(principal: HumanPrincipal, id: string): Promise<AssetDto> {
    return this.toDto(await this.authorisedHuman(principal, id));
  }

  async downloadStream(
    agentId: string,
    id: string,
  ): Promise<{ asset: Asset; stream: Readable }> {
    return this.download(await this.authorisedAgent(agentId, id));
  }

  async downloadHumanStream(
    principal: HumanPrincipal,
    id: string,
  ): Promise<{ asset: Asset; stream: Readable }> {
    return this.download(await this.authorisedHuman(principal, id));
  }

  private download(asset: Asset): { asset: Asset; stream: Readable } {
    if (asset.status !== AssetStatus.Ready || !asset.storageKey) {
      throw new UnprocessableEntityException('asset is not ready');
    }
    const release = this.streams.acquire();
    return {
      asset,
      stream: Readable.from(decryptAssetStream(this.storage, this.crypto, asset, release)),
    };
  }

  private async authorisedAgent(agentId: string, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.ownerPrincipalKind !== 'human' && asset.ownerAgentId === agentId) return asset;
    const threadIds = await this.linkedThreadIds(id);
    for (const threadId of threadIds) {
      const member = await this.dataSource.getRepository(ThreadMember).findOne({
        where: { threadId, agentId },
      });
      if (member) return asset;
    }
    throw new ForbiddenException('Agent cannot access this asset');
  }

  /**
   * Human participant access: own asset, or an asset attached to a
   * message in a thread the human currently belongs to (same tenant).
   * Monitor grants are a separate path (ViewerAssetsAccess) and never
   * widen this one; foreign/cross-tenant assets are a plain 404.
   */
  private async authorisedHuman(principal: HumanPrincipal, id: string): Promise<Asset> {
    const asset = await this.repo().findOne({
      where: { id, tenantId: principal.organizationId },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (assetOwnedBy(asset, this.humanRef(principal))) return asset;
    const threadIds = await this.linkedThreadIds(id);
    for (const threadId of threadIds) {
      const member = await this.dataSource.getRepository(ThreadMember).findOne({
        where: { threadId, principalKind: 'human', humanUserId: principal.userId },
      });
      if (member) return asset;
    }
    throw new NotFoundException('Asset not found');
  }

  private async linkedThreadIds(assetId: string): Promise<string[]> {
    const links = await this.dataSource.getRepository(MessageAsset)
      .find({ where: { assetId } });
    const threadIds: string[] = [];
    for (const link of links) {
      const message = await this.dataSource.getRepository(Message)
        .findOne({ where: { id: link.messageId } });
      if (message) threadIds.push(message.threadId);
    }
    return [...new Set(threadIds)];
  }

  async cleanupExpired(now = new Date(), tenantId?: string): Promise<AssetCleanupResult> {
    return cleanupExpiredAssets(this.dataSource, this.storage, now, tenantId);
  }

  async expireUnattached(now = new Date(), tenantId?: string): Promise<number> {
    return (await this.cleanupExpired(now, tenantId)).expiredAssets;
  }

  toDto(asset: Asset): AssetDto { return toAssetDto(asset); }
}
