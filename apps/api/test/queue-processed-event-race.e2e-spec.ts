import { randomBytes, randomUUID } from 'node:crypto';
// Test-environment isolation MUST be imported first (see test-env.ts).
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CryptoModule } from '../src/crypto/crypto.module';
import { Agent } from '../src/database/entities/agent.entity';
import { Message, MessageStatus } from '../src/database/entities/message.entity';
import { ProcessedEvent } from '../src/database/entities/processed-event.entity';
import { ThreadKind } from '../src/database/entities/thread.entity';
import { MessagingService } from '../src/messaging/messaging.service';
import { MessagingModule } from '../src/messaging/messaging.module';
import { QueueService } from '../src/queue/queue.service';
import { QueueModule } from '../src/queue/queue.module';
import { TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions } from './test-db';
import { restoreTestEnv } from './test-env';

// Test-only master key: generated fresh per run, never a real key.
process.env.MASTER_KEY = randomBytes(32).toString('hex');

/**
 * Review V2 finding 6.3: the processed-event record in `applyAck` was
 * find-then-insert. Two recipients of the same group message acking
 * concurrently could both pass the find, and the loser's INSERT then
 * violated `UQ_processed_events_message_handler` (23505), failing a
 * legitimate ack (and rolling back its queue-entry update).
 *
 * The fix records the event with `INSERT ... ON CONFLICT DO NOTHING`
 * inside the ack transaction, so both acks succeed and exactly one
 * processed-event row exists per message.
 */
describe('Queue processed-event race (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let messaging: MessagingService;
  let queue: QueueService;
  let ds: DataSource;
  let hanah: Agent;
  let peter: Agent;
  let ethan: Agent;

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter, ethan] = await agentRepo.save([
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-hanah', displayName: 'Hanah' }),
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', displayName: 'Peter' }),
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-ethan', displayName: 'Ethan' }),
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
    ds = moduleRef.get(DataSource);
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('6.3: two recipients acking the same group message concurrently both succeed, one processed-event row', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Group, [
      peter.handle,
      ethan.handle,
    ]);
    // Many rounds: pre-fix the race is timing-dependent, so a single
    // round can pass by luck. Every round must satisfy the invariant.
    for (let round = 0; round < 30; round++) {
      const sent = await messaging.sendMessage(
        hanah.id,
        thread.id,
        `group race ${round}`,
        randomUUID(),
      );
      const [peterClaim, ethanClaim] = await Promise.all([
        queue.claim(peter.id),
        queue.claim(ethan.id),
      ]);
      const peterEntry = peterClaim.entries.find(
        (e) => e.messageId === sent.messageId,
      );
      const ethanEntry = ethanClaim.entries.find(
        (e) => e.messageId === sent.messageId,
      );
      expect(peterEntry).toBeDefined();
      expect(ethanEntry).toBeDefined();

      const [peterAck, ethanAck] = await Promise.all([
        queue.ack(peter.id, peterClaim.batchId, [peterEntry!.id]),
        queue.ack(ethan.id, ethanClaim.batchId, [ethanEntry!.id]),
      ]);
      expect(peterAck.acked).toEqual([peterEntry!.id]);
      expect(peterAck.missing).toEqual([]);
      expect(ethanAck.acked).toEqual([ethanEntry!.id]);
      expect(ethanAck.missing).toEqual([]);

      const events = await ds.getRepository(ProcessedEvent).find({
        where: { messageId: sent.messageId, handler: 'queue.ack' },
      });
      expect(events).toHaveLength(1);

      const message = await ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } });
      expect(message?.status).toBe(MessageStatus.Acked);
    }
  }, 120_000);

  it('6.3: concurrent MCP ackByMessageIds for the same group message also both succeed', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Group, [
      peter.handle,
      ethan.handle,
    ]);
    for (let round = 0; round < 10; round++) {
      const sent = await messaging.sendMessage(
        hanah.id,
        thread.id,
        `group mcp race ${round}`,
        randomUUID(),
      );
      await Promise.all([queue.claim(peter.id), queue.claim(ethan.id)]);
      const [peterAck, ethanAck] = await Promise.all([
        queue.ackByMessageIds(peter.id, [sent.messageId]),
        queue.ackByMessageIds(ethan.id, [sent.messageId]),
      ]);
      expect(peterAck.acked).toEqual([sent.messageId]);
      expect(ethanAck.acked).toEqual([sent.messageId]);
      const events = await ds.getRepository(ProcessedEvent).find({
        where: { messageId: sent.messageId, handler: 'queue.ack' },
      });
      expect(events).toHaveLength(1);
    }
  }, 120_000);
});
