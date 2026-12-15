import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AssetsModule } from '../src/assets/assets.module';
import { AssetsService } from '../src/assets/assets.service';
import { CryptoModule } from '../src/crypto/crypto.module';
import { Agent } from '../src/database/entities/agent.entity';
import { ThreadKind } from '../src/database/entities/thread.entity';
import { MessagingModule } from '../src/messaging/messaging.module';
import { MessagingService } from '../src/messaging/messaging.service';
import { QueueModule } from '../src/queue/queue.module';
import { QueueService } from '../src/queue/queue.service';
import { TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions } from './test-db';
import { restoreTestEnv } from './test-env';

process.env.MASTER_KEY = randomBytes(32).toString('hex');
process.env.ASSET_MASTER_KEY = randomBytes(32).toString('hex');
process.env.CANONICAL_WRITES_ENABLED = 'true';

describe('M7 assets (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let assets: AssetsService;
  let messaging: MessagingService;
  let queue: QueueService;
  let hanah: Agent;
  let peter: Agent;
  let outsider: Agent;
  let threadId: string;

  beforeAll(async () => {
    process.env.ASSET_STORAGE_DIR = await mkdtemp(join(tmpdir(), 'kanso-assets-'));
    seedDs = await resetTestDb();
    const repo = seedDs.getRepository(Agent);
    [hanah, peter, outsider] = await repo.save([
      repo.create({ handle: 'muse-hanah', displayName: 'Hanah' }),
      repo.create({ handle: 'muse-peter', displayName: 'Peter' }),
      repo.create({ handle: 'muse-outsider', displayName: 'Outsider' }),
    ]);
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({ type: 'postgres', ...testDbOptions(), entities: TEST_ENTITIES, synchronize: false } as never),
        CryptoModule, AssetsModule, MessagingModule, QueueModule,
      ],
    }).compile();
    await moduleRef.init();
    assets = moduleRef.get(AssetsService);
    messaging = moduleRef.get(MessagingService);
    queue = moduleRef.get(QueueService);
    threadId = (await messaging.createThread(hanah.id, ThreadKind.Direct, [peter.handle])).id;
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('round-trips text + file, authorises recipient and rejects outsider', async () => {
    const bytes = Buffer.from('hello asset\n');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const upload = await assets.createUpload(hanah.id, {
      filename: 'hello.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256,
    });
    await expect(messaging.sendMessageInput(hanah.id, threadId, {
      schemaVersion: 1,
      parts: [{ type: 'file', assetId: upload.id, filename: 'hello.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256 }],
      idempotencyKey: randomUUID(),
    })).rejects.toThrow('not ready');
    await assets.putChunk(hanah.id, upload.id, 0, bytes);
    await assets.complete(hanah.id, upload.id);
    const sent = await messaging.sendMessageInput(hanah.id, threadId, {
      schemaVersion: 1,
      parts: [
        { type: 'text', text: 'file đây' },
        { type: 'file', assetId: upload.id, filename: 'hello.txt', mimeType: 'text/plain', sizeBytes: bytes.length, sha256 },
      ],
      idempotencyKey: randomUUID(),
    });
    const claimed = await queue.claim(peter.id, 10);
    expect(claimed.messages.find((m) => m.id === sent.messageId)?.parts).toHaveLength(2);
    expect((await assets.download(peter.id, upload.id)).bytes.equals(bytes)).toBe(true);
    await expect(assets.download(outsider.id, upload.id)).rejects.toThrow('cannot access');
  });
});
