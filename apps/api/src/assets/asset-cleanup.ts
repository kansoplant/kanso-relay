import { DataSource } from 'typeorm';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { AssetStorageAdapter } from './asset-storage';

const CLEANUP_BATCH = 100;

export interface AssetCleanupResult {
  expiredAssets: number;
  orphanedAssets: number;
}

export async function deleteAssetChunks(
  storage: AssetStorageAdapter,
  asset: Asset,
): Promise<void> {
  await Promise.all(Array.from({ length: asset.totalChunks }, (_, index) =>
    storage.delete(`uploads/${asset.id}/${index}`)));
  if (asset.storageKey?.startsWith('blobs/')) {
    await storage.delete(asset.storageKey);
  }
}

/**
 * Expire unattached uploads and attached assets whose last message link was
 * purged by retention. Candidate rows are locked and the no-link predicate
 * is checked in the same query, so a concurrent attach either wins first
 * (asset is skipped/linked) or waits and then sees the expired status.
 * Storage deletion is retryable: expired rows retain storageKey until the
 * blobs are gone.
 */
export async function cleanupExpiredAssets(
  dataSource: DataSource,
  storage: AssetStorageAdapter,
  now: Date,
  tenantId?: string,
): Promise<AssetCleanupResult> {
  const candidates = await dataSource.transaction(async (manager) => {
    const rows = await manager.query(
      `SELECT a.id,
              (a.attached_at IS NOT NULL AND a.status = 'ready' AND NOT EXISTS (
                 SELECT 1 FROM message_assets ma WHERE ma.asset_id = a.id
               )) AS orphaned
         FROM assets a
        WHERE (
                (a.attached_at IS NULL AND a.expires_at <= $1 AND a.status <> 'expired')
                OR a.status = 'expired' AND (
                    a.storage_key IS NOT NULL OR jsonb_array_length(a.received_chunks) > 0
                  )
                OR (
                  a.attached_at IS NOT NULL AND a.status = 'ready' AND NOT EXISTS (
                    SELECT 1 FROM message_assets ma WHERE ma.asset_id = a.id
                  )
                )
              )
          AND ($3::uuid IS NULL OR a.tenant_id = $3)
        ORDER BY a.updated_at ASC
        LIMIT $2
        FOR UPDATE OF a SKIP LOCKED`,
      [now, CLEANUP_BATCH, tenantId ?? null],
    ) as { id: string; orphaned: boolean }[];
    const repo = manager.getRepository(Asset);
    const assets: { asset: Asset; orphaned: boolean }[] = [];
    for (const row of rows) {
      const asset = await repo.findOne({ where: tenantId ? { id: row.id, tenantId } : { id: row.id } });
      if (!asset) continue;
      if (asset.status !== AssetStatus.Expired) {
        asset.status = AssetStatus.Expired;
        asset.expiresAt = now;
        await repo.save(asset);
      }
      assets.push({ asset, orphaned: row.orphaned });
    }
    return assets;
  });

  let expiredAssets = 0;
  let orphanedAssets = 0;
  for (const { asset, orphaned } of candidates) {
    await deleteAssetChunks(storage, asset);
    asset.storageKey = null;
    asset.receivedChunks = [];
    await dataSource.getRepository(Asset).save(asset);
    expiredAssets += 1;
    if (orphaned) orphanedAssets += 1;
  }
  return { expiredAssets, orphanedAssets };
}
