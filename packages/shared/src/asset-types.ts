export const ASSET_LIMITS = {
  maxFileBytes: 50 * 1024 * 1024,
  maxAssetsPerMessage: 10,
  defaultChunkBytes: 1024 * 1024,
  minChunkBytes: 64 * 1024,
  maxChunkBytes: 8 * 1024 * 1024,
  unattachedTtlMs: 24 * 60 * 60 * 1000,
} as const;

export type AssetStatus =
  | 'uploading'
  | 'completing'
  | 'ready'
  | 'failed'
  | 'expired';

export interface AssetDto {
  id: string;
  owner: import('./principal-types').PrincipalDto;
  ownerAgentId: string | null;
  ownerUserId: string | null;
  filename: string;
  mimeType: string;
  detectedMimeType: string | null;
  sizeBytes: number;
  sha256: string;
  status: AssetStatus;
  chunkSizeBytes: number;
  totalChunks: number;
  receivedChunks: number[];
  width: number | null;
  height: number | null;
  attachedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAssetUploadInput {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  chunkSizeBytes?: number;
}
