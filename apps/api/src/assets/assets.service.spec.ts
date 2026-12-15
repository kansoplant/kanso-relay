import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { AssetCryptoService } from './asset-crypto.service';
import { AssetsService } from './assets.service';
import { detectMime } from './mime-detector';

class MemoryStorage {
  files = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer) { this.files.set(key, Buffer.from(bytes)); }
  async get(key: string) { const value = this.files.get(key); if (!value) throw new Error('missing'); return Buffer.from(value); }
  stream(key: string) { return Readable.from(this.files.get(key) ?? []); }
  async stat(key: string) { const value = this.files.get(key); return value ? { sizeBytes: value.length } : null; }
  async delete(key: string) { this.files.delete(key); }
}

function harness() {
  process.env.ASSET_MASTER_KEY = '11'.repeat(32);
  process.env.ASSET_KEY_ID = 'asset-v2';
  process.env.ASSET_PREVIOUS_KEYS = JSON.stringify({ 'asset-v1': '22'.repeat(32) });
  const rows: Asset[] = [];
  const repo = {
    create: (value: Partial<Asset>) => value as Asset,
    save: async (value: Asset) => {
      if (!value.id) value.id = randomUUID();
      value.createdAt ??= new Date(); value.updatedAt = new Date();
      const index = rows.findIndex((row) => row.id === value.id);
      if (index >= 0) rows[index] = value; else rows.push(value);
      return value;
    },
    findOne: async ({ where }: { where: { id: string } }) => rows.find((row) => row.id === where.id) ?? null,
    find: async () => rows,
  };
  const dataSource = { getRepository: () => repo };
  const storage = new MemoryStorage();
  return { service: new AssetsService(dataSource as never, new AssetCryptoService(), storage), storage, rows };
}

describe('AssetsService', () => {
  it('uploads chunks resumably, verifies MIME/checksum, encrypts and downloads', async () => {
    const { service, storage } = harness();
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(70000, 7),
    ]);
    bytes.writeUInt32BE(10, 16); bytes.writeUInt32BE(20, 20);
    const upload = await service.createUpload('owner', {
      filename: 'a.png', mimeType: 'image/png', sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), chunkSizeBytes: 65536,
    });
    await service.putChunk('owner', upload.id, 1, bytes.subarray(65536));
    await service.putChunk('owner', upload.id, 0, bytes.subarray(0, 65536));
    const ready = await service.complete('owner', upload.id);
    expect(ready.status).toBe(AssetStatus.Ready);
    expect(ready.width).toBe(10);
    expect([...storage.files.values()][0].equals(bytes)).toBe(false);
    await expect(service.download('other', upload.id)).rejects.toThrow('cannot access');
    expect((await service.download('owner', upload.id)).bytes.equals(bytes)).toBe(true);
  });

  it('rejects oversized uploads and MIME mismatch', async () => {
    const { service } = harness();
    await expect(service.createUpload('owner', {
      filename: 'x.txt', mimeType: 'text/plain', sizeBytes: 50 * 1024 * 1024 + 1,
      sha256: 'a'.repeat(64),
    })).rejects.toThrow('sizeBytes');
    const bytes = Buffer.from('%PDF-1.7\nhello');
    const upload = await service.createUpload('owner', {
      filename: 'x.png', mimeType: 'image/png', sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'), chunkSizeBytes: 65536,
    });
    await service.putChunk('owner', upload.id, 0, bytes);
    await expect(service.complete('owner', upload.id)).rejects.toThrow('MIME');
  });

  it('detects common document and media types from content', () => {
    expect(detectMime(Buffer.from('%PDF-'), 'x.bin')?.mimeType).toBe('application/pdf');
    expect(detectMime(Buffer.from('hello'), 'x.md')?.mimeType).toBe('text/markdown');
  });

  it('decrypts assets encrypted with a previous rotated key', () => {
    process.env.ASSET_MASTER_KEY = '22'.repeat(32);
    process.env.ASSET_KEY_ID = 'asset-v1';
    const oldCrypto = new AssetCryptoService();
    const encrypted = oldCrypto.encrypt(Buffer.from('secret'));
    process.env.ASSET_MASTER_KEY = '11'.repeat(32);
    process.env.ASSET_KEY_ID = 'asset-v2';
    process.env.ASSET_PREVIOUS_KEYS = JSON.stringify({ 'asset-v1': '22'.repeat(32) });
    const rotated = new AssetCryptoService();
    expect(rotated.decrypt(encrypted.ciphertext, encrypted.nonce, encrypted.keyId).toString()).toBe('secret');
  });
});
