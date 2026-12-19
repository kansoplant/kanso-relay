import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Agent } from '../database/entities/agent.entity';
import { AssetCryptoService } from './asset-crypto.service';
import { AssetsService } from './assets.service';
import { detectMime } from './mime-detector';

class MemoryStorage {
  files = new Map<string, Buffer>();
  async putStream(key: string, bytes: AsyncIterable<Buffer>) {
    const parts: Buffer[] = [];
    for await (const part of bytes) parts.push(Buffer.from(part));
    this.files.set(key, Buffer.concat(parts));
  }
  async promote(provisionalKey: string, finalKey: string) {
    const value = this.files.get(provisionalKey);
    if (!value) throw new Error('missing provisional');
    this.files.set(finalKey, value);
    this.files.delete(provisionalKey);
  }
  async get(key: string) {
    const value = this.files.get(key);
    if (!value) throw new Error('missing');
    return Buffer.from(value);
  }
  stream(key: string) { return Readable.from(this.files.get(key) ?? []); }
  async stat(key: string) {
    const value = this.files.get(key);
    return value ? { sizeBytes: value.length } : null;
  }
  async delete(key: string) { this.files.delete(key); }
}

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(Buffer.from(part as Buffer));
  return Buffer.concat(parts);
}

function harness() {
  process.env.ASSET_MASTER_KEY = '11'.repeat(32);
  process.env.ASSET_KEY_ID = 'asset-v2';
  process.env.ASSET_PREVIOUS_KEYS = JSON.stringify({ 'asset-v1': '22'.repeat(32) });
  process.env.ASSET_MAX_CONCURRENT_STREAMS = '4';
  const rows: Asset[] = [];
  const repo = {
    create: (value: Partial<Asset>) => value as Asset,
    save: async (value: Asset) => {
      if (!value.id) value.id = randomUUID();
      value.createdAt ??= new Date();
      value.updatedAt = new Date();
      const index = rows.findIndex((row) => row.id === value.id);
      if (index >= 0) rows[index] = value; else rows.push(value);
      return value;
    },
    findOne: async ({ where }: { where: { id: string } }) =>
      rows.find((row) => row.id === where.id) ?? null,
    find: async () => rows,
  };
  const agentRepo = {
    findOne: async ({ where }: { where: { id: string } }) =>
      ({ id: where.id, tenantId: '00000000-0000-4000-8000-000000000001' }),
  };
  const dataSource = {
    getRepository: (entity: unknown) => (entity === Agent ? agentRepo : repo),
    transaction: async (callback: (manager: unknown) => Promise<unknown>) =>
      callback({ getRepository: () => repo }),
  };
  const storage = new MemoryStorage();
  return {
    service: new AssetsService(dataSource as never, new AssetCryptoService(), storage),
    storage,
    rows,
  };
}

describe('AssetsService', () => {
  it('encrypts chunks before storage, verifies and streams download', async () => {
    const { service, storage } = harness();
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(70000, 7),
    ]);
    bytes.writeUInt32BE(10, 16);
    bytes.writeUInt32BE(20, 20);
    const upload = await service.createUpload('owner', {
      filename: 'a.png', mimeType: 'image/png', sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), chunkSizeBytes: 65536,
    });
    await service.putChunk('owner', upload.id, 1, bytes.subarray(65536));
    await service.putChunk('owner', upload.id, 0, bytes.subarray(0, 65536));

    // Regression: neither stored chunk may contain the plaintext chunk.
    for (const stored of storage.files.values()) {
      expect(stored.equals(bytes.subarray(0, 65536))).toBe(false);
      expect(stored.subarray(0, 4).toString()).toBe('KAC1');
    }

    const ready = await service.complete('owner', upload.id);
    expect(ready.status).toBe(AssetStatus.Ready);
    expect(ready.width).toBe(10);
    expect(ready.height).toBe(20);
    await expect(service.downloadStream('other', upload.id)).rejects.toThrow('cannot access');
    const download = await service.downloadStream('owner', upload.id);
    expect((await collect(download.stream)).equals(bytes)).toBe(true);
  });

  it('does not let a slow chunk stream overwrite a ready asset', async () => {
    const { service, storage } = harness();
    const original = Buffer.from('original text');
    const replacement = Buffer.from('replaced text');
    expect(replacement.length).toBe(original.length);
    const upload = await service.createUpload('owner', {
      filename: 'a.txt', mimeType: 'text/plain', sizeBytes: original.length,
      sha256: createHash('sha256').update(original).digest('hex'),
      chunkSizeBytes: 65536,
    });
    await service.putChunk('owner', upload.id, 0, original);

    let releaseStream!: () => void;
    const gate = new Promise<void>((resolve) => { releaseStream = resolve; });
    async function* slowReplacement(): AsyncGenerator<Buffer> {
      yield replacement.subarray(0, 4);
      await gate;
      yield replacement.subarray(4);
    }
    const slowPut = service.putChunkStream(
      'owner', upload.id, 0, slowReplacement(), replacement.length,
    );
    // Let putChunkStream pass its initial uploading check and block mid-stream.
    await new Promise((resolve) => setImmediate(resolve));
    const ready = await service.complete('owner', upload.id);
    expect(ready.status).toBe(AssetStatus.Ready);
    releaseStream();
    await expect(slowPut).rejects.toThrow('asset is not uploading');
    expect([...storage.files.keys()]).toEqual([`uploads/${upload.id}/0`]);
    const download = await service.downloadStream('owner', upload.id);
    expect((await collect(download.stream)).equals(original)).toBe(true);
  });

  it('rejects oversized uploads, oversized chunk streams and MIME mismatch', async () => {
    const { service, storage } = harness();
    await expect(service.createUpload('owner', {
      filename: 'x.txt', mimeType: 'text/plain', sizeBytes: 50 * 1024 * 1024 + 1,
      sha256: 'a'.repeat(64),
    })).rejects.toThrow('sizeBytes');

    const bytes = Buffer.from('%PDF-1.7\nhello');
    const upload = await service.createUpload('owner', {
      filename: 'x.png', mimeType: 'image/png', sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), chunkSizeBytes: 65536,
    });
    await expect(service.putChunkStream(
      'owner', upload.id, 0, Readable.from([Buffer.alloc(bytes.length + 1)]),
    )).rejects.toThrow(`chunk must be ${bytes.length} bytes`);
    expect(storage.files.size).toBe(0);

    await service.putChunk('owner', upload.id, 0, bytes);
    await expect(service.complete('owner', upload.id)).rejects.toThrow('MIME');
    expect(storage.files.size).toBe(0);
  });

  it('detects document/media types and JPEG/WebP dimensions from content', () => {
    expect(detectMime(Buffer.from('%PDF-'), 'x.bin')?.mimeType).toBe('application/pdf');
    expect(detectMime(Buffer.from('hello'), 'x.md')?.mimeType).toBe('text/markdown');

    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x20, 0x00, 0x10,
      0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);
    expect(detectMime(jpeg, 'x.jpg')).toEqual({
      mimeType: 'image/jpeg', width: 16, height: 32,
    });

    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBP', 8, 'ascii');
    webp.write('VP8X', 12, 'ascii');
    webp.writeUIntLE(639, 24, 3);
    webp.writeUIntLE(479, 27, 3);
    expect(detectMime(webp, 'x.webp')).toEqual({
      mimeType: 'image/webp', width: 640, height: 480,
    });
  });

  it('decrypts chunks encrypted with a previous rotated key', () => {
    process.env.ASSET_MASTER_KEY = '22'.repeat(32);
    process.env.ASSET_KEY_ID = 'asset-v1';
    const oldCrypto = new AssetCryptoService();
    const encrypted = oldCrypto.encryptChunk(Buffer.from('secret'), 'asset-1', 0);
    process.env.ASSET_MASTER_KEY = '11'.repeat(32);
    process.env.ASSET_KEY_ID = 'asset-v2';
    process.env.ASSET_PREVIOUS_KEYS = JSON.stringify({ 'asset-v1': '22'.repeat(32) });
    const rotated = new AssetCryptoService();
    expect(rotated.decryptChunk(encrypted, 'asset-1', 0).toString()).toBe('secret');
    expect(() => rotated.decryptChunk(encrypted, 'asset-1', 1)).toThrow();
  });
});
