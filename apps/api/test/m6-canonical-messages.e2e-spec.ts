import { randomBytes, randomUUID } from 'node:crypto';
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CryptoModule } from '../src/crypto/crypto.module';
import { CryptoService } from '../src/crypto/crypto.service';
import { Agent } from '../src/database/entities/agent.entity';
import {
  Message,
  MessageContentFormat,
} from '../src/database/entities/message.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';
import { ThreadKind } from '../src/database/entities/thread.entity';
import { MessagingModule } from '../src/messaging/messaging.module';
import { MessagingService } from '../src/messaging/messaging.service';
import { QueueModule } from '../src/queue/queue.module';
import { QueueService } from '../src/queue/queue.service';
import {
  TEST_ENTITIES,
  dropTestDb,
  resetTestDb,
  testDbOptions,
} from './test-db';
import { restoreTestEnv } from './test-env';

process.env.MASTER_KEY = randomBytes(32).toString('hex');

describe('M6 canonical typed messages (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let messaging: MessagingService;
  let queue: QueueService;
  let crypto: CryptoService;
  let ds: DataSource;
  let hanah: Agent;
  let peter: Agent;
  let threadId: string;

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter] = await agentRepo.save([
      agentRepo.create({ handle: 'muse-hanah', displayName: 'Hanah' }),
      agentRepo.create({ handle: 'muse-peter', displayName: 'Peter' }),
    ]);
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...testDbOptions(),
          entities: TEST_ENTITIES,
          synchronize: false,
        } as never),
        CryptoModule,
        MessagingModule,
        QueueModule,
      ],
    }).compile();
    await moduleRef.init();
    messaging = moduleRef.get(MessagingService);
    queue = moduleRef.get(QueueService);
    crypto = moduleRef.get(CryptoService);
    ds = moduleRef.get(DataSource);
    const thread = await messaging.createThread(
      hanah.id,
      ThreadKind.Direct,
      [peter.handle],
    );
    threadId = thread.id;
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('canonical text+data send claims with parts, metadata and duplicate dedup', async () => {
    const key = randomUUID();
    const correlationId = randomUUID();
    const input = {
      schemaVersion: 1,
      parts: [
        { type: 'text', text: 'Kết quả' },
        { type: 'data', data: { ok: true, count: 2 } },
      ],
      correlationId,
      idempotencyKey: key,
    };
    const sent = await messaging.sendMessageInput(hanah.id, threadId, input);
    const duplicate = await messaging.sendMessageInput(
      hanah.id,
      threadId,
      input,
    );
    expect(sent.contentFormat).toBe(MessageContentFormat.CanonicalV1);
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.messageId).toBe(sent.messageId);
    const entries = await ds
      .getRepository(QueueEntry)
      .find({ where: { messageId: sent.messageId } });
    expect(entries).toHaveLength(1);

    const claimed = await queue.claim(peter.id, 10);
    const message = claimed.messages.find((m) => m.id === sent.messageId);
    expect(message?.contentError).toBeUndefined();
    expect(message?.text).toBe('Kết quả');
    expect(message?.parts).toEqual(input.parts);
    expect(message?.correlationId).toBe(correlationId);
    expect(message?.contentFormat).toBe(MessageContentFormat.CanonicalV1);
  });

  it('legacy send and pre-M6-shaped row claim with exact text', async () => {
    const sent = await messaging.sendMessage(
      hanah.id,
      threadId,
      'tin legacy',
      randomUUID(),
    );
    expect(sent.contentFormat).toBe(MessageContentFormat.LegacyText);

    // Row inserted without the M6 columns takes the migration default.
    const encrypted = crypto.encrypt('tin cũ trước M6');
    const legacyId = randomUUID();
    await ds.query(
      `INSERT INTO messages
         (id, thread_id, sender_agent_id, idempotency_key,
          content_ciphertext, content_nonce, encryption_key_id,
          content_size_bytes, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued', now() + interval '7 days')`,
      [
        legacyId,
        threadId,
        hanah.id,
        randomUUID(),
        encrypted.ciphertext,
        encrypted.nonce,
        encrypted.keyId,
        Buffer.byteLength('tin cũ trước M6', 'utf8'),
      ],
    );
    await ds.getRepository(QueueEntry).save(
      ds.getRepository(QueueEntry).create({
        messageId: legacyId,
        recipientAgentId: peter.id,
      }),
    );

    const claimed = await queue.claim(peter.id, 10);
    const legacy = claimed.messages.find((m) => m.id === sent.messageId);
    const old = claimed.messages.find((m) => m.id === legacyId);
    expect(legacy?.text).toBe('tin legacy');
    expect(old?.contentFormat).toBe(MessageContentFormat.LegacyText);
    expect(old?.text).toBe('tin cũ trước M6');
    expect(old?.parts).toEqual([{ type: 'text', text: 'tin cũ trước M6' }]);
  });

  it('migration down refuses canonical rows, then reverts/reapplies on legacy-only data', async () => {
    await expect(seedDs.undoLastMigration()).rejects.toThrow(
      /canonical_v1 rows exist/,
    );
    await ds.query(
      `DELETE FROM messages WHERE content_format = 'canonical_v1'`,
    );
    await seedDs.undoLastMigration();
    const columns = await seedDs.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'messages' AND column_name = 'content_format'`,
    );
    expect(columns).toHaveLength(0);
    await seedDs.runMigrations();
    const restored = await seedDs.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'messages' AND column_name = 'content_format'`,
    );
    expect(restored).toHaveLength(1);
    const legacy = await seedDs
      .getRepository(Message)
      .findOne({ where: { contentFormat: MessageContentFormat.LegacyText } });
    expect(legacy).not.toBeNull();
  });
});
