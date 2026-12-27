import { UnprocessableEntityException } from '@nestjs/common';
import { ASSET_LIMITS, AssetDto, CreateAssetUploadInput } from '@kanso-relay/shared';
import { Asset } from '../database/entities/asset.entity';
import { ownerPrincipalDto } from './asset-owner';

/** Validate an upload declaration; returns the effective chunk size. */
export function validateUploadInput(input: CreateAssetUploadInput): number {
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
  return chunkSizeBytes;
}

export function toAssetDto(asset: Asset): AssetDto {
  return {
    id: asset.id,
    owner: ownerPrincipalDto(asset),
    ownerAgentId: asset.ownerAgentId,
    ownerUserId: asset.ownerHumanUserId ?? null,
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
