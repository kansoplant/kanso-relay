import { randomBytes, randomUUID } from 'node:crypto';
import './test-env';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CryptoModule } from '../src/crypto/crypto.module';
import { AdminService } from '../src/admin/admin.service';
import { AgentsService } from '../src/agents/agents.service';
import { AuditService } from '../src/audit/audit.service';
import { CryptoService } from '../src/crypto/crypto.service';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import { Agent } from '../src/database/entities/agent.entity';
import {
  Message,
  MessageContentFormat,
} from '../src/database/entities/message.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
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
const originalCanonicalWritesEnabled = process.env.CANONICAL_WRITES_ENABLED;

describe('M6 canonical typed messages (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let messaging: MessagingService;
  let queue: QueueService;
  let crypto: CryptoService;
  let admin: AdminService;
  let ds: DataSource;
  let hanah: Agent;
  let peter: Agent;
  let threadId: string;

  beforeAll(async () => {
    process.env.CANONICAL_WRITES_ENABLED = 'true';
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter] = await agentRepo.save([
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-hanah', displayName: 'Hanah' }),
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', displayName: 'Peter' }),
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
    const audit = new AuditService(ds.getRepository(AuditLog));
    admin = new AdminService(
      ds,
      audit,
      new AgentsService(ds.getRepository(Agent), audit),
      { runOnce: jest.fn() } as never,
    );
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    if (originalCanonicalWritesEnabled === undefined) {
      delete process.env.CANONICAL_WRITES_ENABLED;
    } else {
      process.env.CANONICAL_WRITES_ENABLED = originalCanonicalWritesEnabled;
    }
    restoreTestEnv();
  }, 60_000);

  it('fails closed when canonical writes are OFF without creating a DM, message or audit', async () => {
    const agentRepo = ds.getRepository(Agent);
    const ethan = await agentRepo.save(
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-ethan', displayName: 'Ethan' }),
    );
    const before = {
      threads: await ds.getRepository(Thread).count(),
      messages: await ds.getRepository(Message).count(),
      audits: await ds.getRepository(AuditLog).count(),
    };
    process.env.CANONICAL_WRITES_ENABLED = 'false';
    let disabledModule: TestingModule | undefined;
    try {
      disabledModule = await Test.createTestingModule({
        imports: [
          TypeOrmModule.forRoot({
            type: 'postgres',
            ...testDbOptions(),
            entities: TEST_ENTITIES,
            synchronize: false,
          } as never),
          CryptoModule,
          MessagingModule,
        ],
      }).compile();
      await disabledModule.init();
      const disabledMessaging = disabledModule.get(MessagingService);
      await expect(
        disabledMessaging.sendToRecipientInput(hanah.id, ethan.handle, {
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'must not persist' }],
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await ds.getRepository(Thread).count()).toBe(before.threads);
      expect(await ds.getRepository(Message).count()).toBe(before.messages);
      expect(await ds.getRepository(AuditLog).count()).toBe(before.audits);
    } finally {
      process.env.CANONICAL_WRITES_ENABLED = 'true';
      if (disabledModule) await disabledModule.close();
    }
  });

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
         (id, tenant_id, thread_id, sender_agent_id, idempotency_key,
          content_ciphertext, content_nonce, encryption_key_id,
          content_size_bytes, status, expires_at)
       VALUES ($1,'00000000-0000-4000-8000-000000000001',$2,$3,$4,$5,$6,$7,$8,'queued', now() + interval '7 days')`,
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
        tenantId: '00000000-0000-4000-8000-000000000001',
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

  it('canonical claim renews and ACKs without plaintext in DB, logs, audit or admin', async () => {
    const secret = `M6-PLAINTEXT-${randomUUID()}`;
    const logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (method) => jest.spyOn(Logger.prototype, method).mockImplementation(),
    );
    try {
      const sent = await messaging.sendMessageInput(hanah.id, threadId, {
        schemaVersion: 1,
        parts: [
          { type: 'text', text: secret },
          { type: 'data', data: { secret } },
        ],
        idempotencyKey: randomUUID(),
      });
      const claimed = await queue.claim(peter.id, 100);
      const entry = claimed.entries.find((e) => e.messageId === sent.messageId);
      expect(entry).toBeDefined();
      expect(
        claimed.messages.find((m) => m.id === sent.messageId)?.text,
      ).toBe(secret);

      const renewed = await queue.renew(peter.id, claimed.batchId);
      expect(renewed.renewed).toContain(entry!.id);
      const acked = await queue.ack(peter.id, claimed.batchId, [entry!.id]);
      expect(acked.acked).toEqual([entry!.id]);
      expect(acked.missing).toEqual([]);
      const storedEntry = await ds
        .getRepository(QueueEntry)
        .findOneByOrFail({ id: entry!.id });
      expect(storedEntry.status).toBe('acked');
      expect(storedEntry.renewalCount).toBe(1);

      const inspected = await admin.inspectMessage(
        sent.messageId,
        'M6 gate metadata check',
        { handle: hanah.handle, agentId: hanah.id } as never,
      );
      expect(inspected).toMatchObject({
        messageId: sent.messageId,
        contentFormat: MessageContentFormat.CanonicalV1,
        contentRedacted: true,
      });
      expect(inspected).not.toHaveProperty('text');
      expect(inspected).not.toHaveProperty('parts');
      expect(inspected).not.toHaveProperty('extensions');

      const rawRows = await ds.query(
        `SELECT encode(content_ciphertext, 'hex') AS ciphertext,
                encode(content_nonce, 'hex') AS nonce,
                content_format, content_schema_version
           FROM messages WHERE id = $1`,
        [sent.messageId],
      );
      const auditRows = await ds.getRepository(AuditLog).find({
        where: { targetId: sent.messageId },
      });
      expect(auditRows.map((r) => r.action)).toEqual(
        expect.arrayContaining(['message.send', 'message.inspect']),
      );
      expect(
        auditRows.find((r) => r.action === 'message.inspect')?.metadata,
      ).toMatchObject({ redacted: true, format: 'canonical_v1' });
      const observable = JSON.stringify({
        rawRows,
        auditRows,
        inspected,
        logs: logSpies.flatMap((spy) => spy.mock.calls),
      });
      expect(observable).not.toContain(secret);
    } finally {
      for (const spy of logSpies) spy.mockRestore();
    }
  });

  it('canonical lease expiry retries with backoff and eventually dead-letters', async () => {
    const sent = await messaging.sendMessageInput(hanah.id, threadId, {
      schemaVersion: 1,
      parts: [{ type: 'text', text: 'retry canonical' }],
      idempotencyKey: randomUUID(),
    });
    const entryRepo = ds.getRepository(QueueEntry);
    let entry = await entryRepo.findOneByOrFail({ messageId: sent.messageId });

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const claimed = await queue.claim(peter.id, 100);
      expect(claimed.entries.some((e) => e.id === entry.id)).toBe(true);
      entry = await entryRepo.findOneByOrFail({ id: entry.id });
      expect(entry.status).toBe('claimed');
      expect(entry.attemptCount).toBe(attempt);
      await entryRepo.update(
        { id: entry.id },
        { leasedUntil: new Date(Date.now() - 1000) },
      );
      const result = await queue.requeueExpired(peter.id);
      entry = await entryRepo.findOneByOrFail({ id: entry.id });
      if (attempt < 5) {
        expect(result.requeued).toBeGreaterThanOrEqual(1);
        expect(entry.status).toBe('pending');
        expect(entry.nextRetryAt).not.toBeNull();
        await entryRepo.update({ id: entry.id }, { nextRetryAt: null });
      } else {
        expect(result.deadLettered).toBeGreaterThanOrEqual(1);
        expect(entry.status).toBe('dead_letter');
      }
    }
    const message = await ds
      .getRepository(Message)
      .findOneByOrFail({ id: sent.messageId });
    expect(message.status).toBe('dead_letter');
  });

  it('unknown and corrupt canonical rows are isolated from valid claim content', async () => {
    const valid = await messaging.sendMessageInput(hanah.id, threadId, {
      schemaVersion: 1,
      parts: [{ type: 'text', text: 'valid neighbour' }],
      idempotencyKey: randomUUID(),
    });
    const messageRepo = ds.getRepository(Message);
    const entryRepo = ds.getRepository(QueueEntry);
    const createdAt = new Date();
    const unknownId = randomUUID();
    const unknownPlaintext = JSON.stringify({
      schemaVersion: 1,
      messageId: unknownId,
      threadId,
      senderAgentId: hanah.id,
      createdAt: createdAt.toISOString(),
      parts: [{ type: 'future', value: 'must-not-leak' }],
    });
    const unknownEncrypted = crypto.encrypt(unknownPlaintext);
    const corruptId = randomUUID();
    const corruptEncrypted = crypto.encrypt('corrupt canonical neighbour');
    const badRows = [
      {
        id: unknownId,
        encrypted: unknownEncrypted,
        size: Buffer.byteLength(unknownPlaintext),
      },
      {
        id: corruptId,
        encrypted: {
          ...corruptEncrypted,
          ciphertext: Buffer.from(corruptEncrypted.ciphertext).fill(0),
        },
        size: Buffer.byteLength('corrupt canonical neighbour'),
      },
    ];
    for (const bad of badRows) {
      await messageRepo.save(
        messageRepo.create({
          tenantId: '00000000-0000-4000-8000-000000000001',
          id: bad.id,
          threadId,
          senderAgentId: hanah.id,
          idempotencyKey: randomUUID(),
          contentCiphertext: bad.encrypted.ciphertext,
          contentNonce: bad.encrypted.nonce,
          encryptionKeyId: bad.encrypted.keyId,
          contentSizeBytes: bad.size,
          contentFormat: MessageContentFormat.CanonicalV1,
          contentSchemaVersion: 1,
          correlationId: null,
          replyToMessageId: null,
          status: 'queued' as never,
          createdAt,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        }),
      );
      await entryRepo.save(
        entryRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', messageId: bad.id, recipientAgentId: peter.id }),
      );
    }

    const claimed = await queue.claim(peter.id, 100);
    const byId = new Map(claimed.messages.map((m) => [m.id, m]));
    expect(byId.get(valid.messageId)?.text).toBe('valid neighbour');
    expect(byId.get(valid.messageId)?.contentError).toBeUndefined();
    for (const bad of badRows) {
      const projected = byId.get(bad.id);
      expect(projected?.contentError?.code).toEqual(expect.any(String));
      expect(projected?.text).toBe('');
      expect(projected?.parts).toEqual([]);
      expect(projected?.extensions).toEqual({});
      expect(JSON.stringify(projected)).not.toContain('must-not-leak');
    }
  });

  it('invalid canonical input is rejected before encryption and writes no row', async () => {
    const secret = `M6-REJECTED-${randomUUID()}`;
    const idempotencyKey = randomUUID();
    const encryptSpy = jest.spyOn(crypto, 'encrypt');
    const logSpies = (['log', 'warn', 'error'] as const).map((method) =>
      jest.spyOn(Logger.prototype, method).mockImplementation(),
    );
    try {
      await expect(
        messaging.sendMessageInput(hanah.id, threadId, {
          schemaVersion: 1,
          parts: [{ type: 'text', text: secret }],
          extensions: { 'unknown.example/flag': true },
          idempotencyKey,
        }),
      ).rejects.toThrow();
      expect(encryptSpy).not.toHaveBeenCalled();
      expect(
        await ds.getRepository(Message).findOne({
          where: { senderAgentId: hanah.id, idempotencyKey },
        }),
      ).toBeNull();
      const auditRows = await ds.getRepository(AuditLog).find();
      expect(
        JSON.stringify({
          auditRows,
          logs: logSpies.flatMap((spy) => spy.mock.calls),
        }),
      ).not.toContain(secret);
    } finally {
      encryptSpy.mockRestore();
      for (const spy of logSpies) spy.mockRestore();
    }
  });

  it('migration down refuses canonical rows, then reverts/reapplies on legacy-only data', async () => {
    // Remove post-M6 migrations (identity/profile/notification/
    // directory/viewer/assets) before testing the M6 migration.
    // Undo by name, not count: new migrations must not shift this.
    const executed = (await seedDs.query(
      `SELECT name FROM migrations ORDER BY id DESC`,
    )) as Array<{ name: string }>;
    for (const { name } of executed) {
      if (name === 'MessageContentFormat20261214220000') break;
      await seedDs.undoLastMigration();
    }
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
