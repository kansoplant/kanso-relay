/**
 * Human-owned assets (ADR-0033) on simulated storage: upload,
 * complete with real MIME verification, participant download,
 * foreign-human 404, wrong-MIME rejection.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Asset } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import type { HumanPrincipal } from '../identity/human-principal';
import { AssetCryptoService } from './asset-crypto.service';
import { AssetsService } from './assets.service';

const ORG = '00000000-0000-4000-8000-000000000001';
const principal: HumanPrincipal = {
  kind: 'human', userId: 'user-1', email: 'a@example.test',
  displayName: 'A Sim', organizationId: ORG, role: 'participant',
  sessionId: 'sess-1', totpVerified: true,
};

class MemoryStorage {
  files = new Map<string, Buffer>();
  async putStream(key: string, bytes: AsyncIterable<Buffer>) {
    const parts: Buffer[] = [];
    for await (const part of bytes) parts.push(Buffer.from(part));
    this.files.set(key, Buffer.concat(parts));
  }
  async promote(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
  async get(key: string) { return Buffer.from(this.files.get(key)!); }
  stream(key: string) { return Readable.from(this.files.get(key) ?? []); }
  async stat(key: string) {
    const value = this.files.get(key);
    return value ? { sizeBytes: value.length } : null;
  }
  async delete(key: string) { this.files.delete(key); }
}

function harness() {
  process.env.ASSET_MASTER_KEY = '11'.repeat(32);
  process.env.ASSET_KEY_ID = 'asset-v2';
  const rows: Asset[] = [];
  const assetRepo = {
    create: (value: Partial<Asset>) => value as Asset,
    save: async (value: Asset) => {
      if (!value.id) value.id = randomUUID();
      value.createdAt ??= new Date();
      value.updatedAt = new Date();
      const index = rows.findIndex((row) => row.id === value.id);
      if (index >= 0) rows[index] = value; else rows.push(value);
      return value;
    },
    findOne: async ({ where }: { where: { id: string; tenantId?: string } }) =>
      rows.find((row) => row.id === where.id &&
        (!where.tenantId || row.tenantId === where.tenantId)) ?? null,
    find: async () => rows,
  };
  const memberRepo = {
    findOne: async () => ({
      organizationId: ORG, userId: 'user-1', role: 'participant', status: 'active',
    }),
  };
  const threadMemberRepo = { findOne: async () => null as unknown };
  const messageAssetRepo = { find: async () => [] as unknown[] };
  const messageRepo: { findOne: () => Promise<unknown> } = { findOne: async () => null };
  const repos = new Map<unknown, unknown>([
    [Asset, assetRepo],
    [OrganizationMember, memberRepo],
    [ThreadMember, threadMemberRepo],
    [MessageAsset, messageAssetRepo],
    [Message, messageRepo],
  ]);
  const dataSource = {
    getRepository: (entity: unknown) => repos.get(entity) ?? assetRepo,
    transaction: async (cb: (m: unknown) => Promise<unknown>) =>
      cb({ getRepository: (entity: unknown) => repos.get(entity) ?? assetRepo }),
  };
  const storage = new MemoryStorage();
  return {
    service: new AssetsService(dataSource as never, new AssetCryptoService(), storage),
    storage, rows, threadMemberRepo, messageAssetRepo, messageRepo,
  };
}

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(Buffer.from(part as Buffer));
  return Buffer.concat(parts);
}

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(100, 7),
]);

describe('human assets (simulated)', () => {
  it('human uploads, completes and downloads own asset', async () => {
    const { service, rows } = harness();
    const upload = await service.createHumanUpload(principal, {
      filename: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      chunkSizeBytes: 65536,
    });
    expect(upload.owner).toMatchObject({ kind: 'human', userId: 'user-1' });
    expect(upload.ownerAgentId).toBeNull();
    expect(rows[0]).toMatchObject({
      ownerPrincipalKind: 'human', ownerHumanUserId: 'user-1', tenantId: ORG,
    });
    await service.putHumanChunkStream(
      principal, upload.id, 0, Readable.from([PNG]), PNG.length);
    const ready = await service.completeHuman(principal, upload.id);
    expect(ready.status).toBe('ready');
    const download = await service.downloadHumanStream(principal, upload.id);
    expect((await collect(download.stream)).equals(PNG)).toBe(true);
  });

  it('foreign human and cross-tenant access are 404', async () => {
    const { service } = harness();
    const upload = await service.createHumanUpload(principal, {
      filename: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      chunkSizeBytes: 65536,
    });
    const other = { ...principal, userId: 'user-2' };
    await expect(service.getHumanMetadata(other, upload.id))
      .rejects.toMatchObject({ status: 404 });
    await expect(service.putHumanChunkStream(
      other, upload.id, 0, Readable.from([PNG]), PNG.length))
      .rejects.toMatchObject({ status: 404 });
    const foreign = {
      ...principal,
      organizationId: '00000000-0000-4000-8000-000000000002',
    };
    await expect(service.getHumanMetadata(foreign, upload.id))
      .rejects.toMatchObject({ status: 404 });
  });

  it('thread participant human can download an attached asset', async () => {
    const h = harness();
    const upload = await h.service.createHumanUpload(principal, {
      filename: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      chunkSizeBytes: 65536,
    });
    await h.service.putHumanChunkStream(
      principal, upload.id, 0, Readable.from([PNG]), PNG.length);
    await h.service.completeHuman(principal, upload.id);
    h.messageAssetRepo.find = async () => [{ messageId: 'msg-1', assetId: upload.id }];
    h.messageRepo.findOne = async () => ({ id: 'msg-1', threadId: 'thread-1' });
    h.threadMemberRepo.findOne = async () => ({ id: 'member-1' });
    const other = { ...principal, userId: 'user-2' };
    const download = await h.service.downloadHumanStream(other, upload.id);
    expect((await collect(download.stream)).equals(PNG)).toBe(true);
  });

  it('wrong declared MIME fails completion and marks asset failed', async () => {
    const { service, rows } = harness();
    const upload = await service.createHumanUpload(principal, {
      filename: 'a.txt', mimeType: 'text/plain', sizeBytes: PNG.length,
      sha256: createHash('sha256').update(PNG).digest('hex'),
      chunkSizeBytes: 65536,
    });
    await service.putHumanChunkStream(
      principal, upload.id, 0, Readable.from([PNG]), PNG.length);
    await expect(service.completeHuman(principal, upload.id))
      .rejects.toMatchObject({ status: 422 });
    expect(rows[0].status).toBe('failed');
  });

  it('monitor/locked human cannot start an upload', async () => {
    const { service } = harness();
    await expect(service.createHumanUpload(
      { ...principal, role: 'monitor' },
      {
        filename: 'a.png', mimeType: 'image/png', sizeBytes: PNG.length,
        sha256: createHash('sha256').update(PNG).digest('hex'),
      },
    )).rejects.toMatchObject({ status: 403 });
  });
});
