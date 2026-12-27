import { UnprocessableEntityException } from '@nestjs/common';
import { AssetMessagePart } from '@kanso-relay/shared';
import { EntityManager, In } from 'typeorm';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';

export async function attachMessageAssets(
  manager: EntityManager,
  sender: string | { kind: 'agent'; agentId: string } | { kind: 'human'; userId: string; organizationId: string },
  messageId: string,
  parts: AssetMessagePart[],
  now: Date,
): Promise<void> {
  if (parts.length === 0) return;
  if (parts.length > 10) throw new UnprocessableEntityException('too many assets');
  const ids = parts.map((part) => part.assetId);
  if (new Set(ids).size !== ids.length) throw new UnprocessableEntityException('duplicate assetId');
  const assets = await manager.getRepository(Asset).find({
    where: { id: In(ids) },
    lock: { mode: 'pessimistic_write' },
  });
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  for (const part of parts) {
    const asset = byId.get(part.assetId);
    const owned = typeof sender === 'string'
      ? asset?.ownerPrincipalKind !== 'human' && asset?.ownerAgentId === sender
      : sender.kind === 'agent'
        ? asset?.ownerPrincipalKind !== 'human' && asset?.ownerAgentId === sender.agentId
        : asset?.ownerPrincipalKind === 'human' &&
          asset?.ownerHumanUserId === sender.userId &&
          asset?.tenantId === sender.organizationId;
    if (!asset || !owned || asset.status !== AssetStatus.Ready) {
      throw new UnprocessableEntityException('asset is not ready for this sender');
    }
    if (asset.expiresAt && asset.expiresAt <= now && !asset.attachedAt) {
      throw new UnprocessableEntityException('asset has expired');
    }
    if (
      asset.filename !== part.filename ||
      asset.detectedMimeType !== part.mimeType ||
      Number(asset.sizeBytes) !== part.sizeBytes ||
      asset.sha256 !== part.sha256
    ) {
      throw new UnprocessableEntityException('asset metadata does not match uploaded asset');
    }
    if (part.type === 'image' && !part.mimeType.startsWith('image/')) {
      throw new UnprocessableEntityException('image part must reference an image asset');
    }
    if (part.type === 'image' &&
        ((part.width !== undefined && part.width !== asset.width) ||
         (part.height !== undefined && part.height !== asset.height))) {
      throw new UnprocessableEntityException('image dimensions do not match uploaded asset');
    }
  }
  await manager.getRepository(MessageAsset).save(parts.map((part, position) =>
    manager.getRepository(MessageAsset).create({ messageId, assetId: part.assetId, position })));
  for (const asset of assets) {
    asset.attachedAt = asset.attachedAt ?? now;
    asset.expiresAt = null;
    await manager.getRepository(Asset).save(asset);
  }
}
