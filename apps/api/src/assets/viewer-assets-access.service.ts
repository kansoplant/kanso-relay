import { HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Readable } from 'node:stream';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { AssetCryptoService } from './asset-crypto.service';
import { ASSET_STORAGE, AssetStorageAdapter } from './asset-storage';

/** Thread-bound asset reads for authorized viewer conversations. */
@Injectable()
export class ViewerAssetsAccess {
  private activeStreams = 0;
  private readonly maxStreams = Math.min(32, Math.max(1, Number(process.env.ASSET_MAX_CONCURRENT_STREAMS ?? 4) || 4));

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: AssetCryptoService,
    @Inject(ASSET_STORAGE) private readonly storage: AssetStorageAdapter,
  ) {}

  async linkedThreadIds(assetId: string): Promise<string[]> {
    const links = await this.dataSource.getRepository(MessageAsset).find({ where: { assetId } });
    if (!links.length) return [];
    const messages = await this.dataSource.getRepository(Message).find({
      where: links.map(({ messageId }) => ({ id: messageId })), select: { threadId: true },
    });
    return [...new Set(messages.map(({ threadId }) => threadId))];
  }

  async download(assetId: string, threadId: string): Promise<{ asset: Asset; stream: Readable }> {
    const linked = await this.dataSource.getRepository(MessageAsset).createQueryBuilder('link')
      .innerJoin(Message, 'message', 'message.id = link.message_id')
      .where('link.asset_id = :assetId AND message.thread_id = :threadId', { assetId, threadId })
      .getExists();
    const asset = linked ? await this.dataSource.getRepository(Asset).findOne({ where: { id: assetId } }) : null;
    if (!asset || asset.status !== AssetStatus.Ready || !asset.storageKey) throw new NotFoundException('Asset not found');
    if (this.activeStreams >= this.maxStreams) throw new HttpException('too many concurrent asset streams', HttpStatus.TOO_MANY_REQUESTS);
    this.activeStreams += 1;
    let released = false;
    const release = () => { if (!released) { released = true; this.activeStreams -= 1; } };
    return { asset, stream: Readable.from(decryptAssetChunks(this.storage, this.crypto, asset, assetId, release)) };
  }
}

async function* decryptAssetChunks(
  storage: AssetStorageAdapter,
  crypto: AssetCryptoService,
  asset: Asset,
  assetId: string,
  release: () => void,
): AsyncGenerator<Buffer> {
  try {
    for (let index = 0; index < asset.totalChunks; index += 1) {
      const encoded = await storage.get(`uploads/${assetId}/${index}`);
      const bytes = crypto.decryptChunk(encoded, assetId, index);
      const expected = index === asset.totalChunks - 1
        ? Number(asset.sizeBytes) - asset.chunkSizeBytes * index : asset.chunkSizeBytes;
      if (bytes.length !== expected) throw new Error('asset chunk size mismatch');
      yield bytes;
    }
  } finally { release(); }
}
