import { randomBytes, randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';
import { CryptoService } from '../crypto/crypto.service';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { MessagingService } from './messaging.service';
import {
  createFakeAgents,
  createFakeAudit,
  createFakeDb,
  createFakePolicy,
} from '../testing/fake-datasource';

const HANAH = { id: '11111111-1111-4111-8111-111111111111', handle: 'muse-hanah' };
const PETER = { id: '22222222-2222-4222-8222-222222222222', handle: 'muse-peter' };
const ETHAN = { id: '33333333-3333-4333-8333-333333333333', handle: 'muse-ethan' };
const THREAD_ID = '44444444-4444-4444-8444-444444444444';
const KEY = () => randomUUID();

function buildService() {
  const db = createFakeDb();
  const crypto = new CryptoService(randomBytes(32).toString('hex'));
  const policy = createFakePolicy(true);
  const agents = createFakeAgents([HANAH, PETER, ETHAN]);
  const audit = createFakeAudit();
  const service = new MessagingService(
    db.dataSource as never,
    crypto,
    policy as never,
    agents as never,
    audit as never,
  );
  return { db, service, policy, agents, audit };
}

const ORIGINAL_CANONICAL_WRITES_ENABLED = process.env.CANONICAL_WRITES_ENABLED;
afterEach(() => {
  if (ORIGINAL_CANONICAL_WRITES_ENABLED === undefined) {
    delete process.env.CANONICAL_WRITES_ENABLED;
  } else {
    process.env.CANONICAL_WRITES_ENABLED = ORIGINAL_CANONICAL_WRITES_ENABLED;
  }
});

describe('MessagingService (mocked repositories)', () => {
  describe('sendMessage validation', () => {
    it('rejects an empty text with 422', async () => {
      const { service } = buildService();
      await expect(
        service.sendMessage(HANAH.id, THREAD_ID, '   ', KEY()),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('rejects a missing / non-UUID idempotency key with 422', async () => {
      const { service } = buildService();
      await expect(
        service.sendMessage(HANAH.id, THREAD_ID, 'hi', 'not-a-uuid'),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('rejects text over 256 KiB with 422', async () => {
      const { service } = buildService();
      await expect(
        service.sendMessage(HANAH.id, THREAD_ID, 'x'.repeat(256 * 1024 + 1), KEY()),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('returns 404 when the sender is not a thread member', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      threadRepo.findOne.mockResolvedValue({
        id: THREAD_ID,
        kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001',
      });
      memberRepo.findOne.mockResolvedValue(null);
      await expect(
        service.sendMessage(HANAH.id, THREAD_ID, 'hi', KEY()),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('sendMessage dedup + transaction', () => {
    it('returns duplicate=true and creates nothing on a repeated key', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      const messageRepo = db.repoFor(Message);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      const existing = {
        id: randomUUID(),
        threadId: THREAD_ID,
        senderAgentId: HANAH.id,
        status: MessageStatus.Queued,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      };
      messageRepo.findOne.mockResolvedValue(existing);
      const key = KEY();
      const res = await service.sendMessage(HANAH.id, THREAD_ID, 'hello', key);
      expect(res.duplicate).toBe(true);
      expect(res.messageId).toBe(existing.id);
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
    });

    it('stores one message + one queue entry per recipient in one transaction', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      const messageRepo = db.repoFor(Message);
      const queueRepo = db.repoFor(QueueEntry);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Group, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      memberRepo.find.mockResolvedValue([
        { threadId: THREAD_ID, agentId: HANAH.id },
        { threadId: THREAD_ID, agentId: PETER.id },
        { threadId: THREAD_ID, agentId: ETHAN.id },
      ]);
      messageRepo.findOne.mockResolvedValue(null);
      const res = await service.sendMessage(HANAH.id, THREAD_ID, 'hello group', KEY());
      expect(db.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(res.duplicate).toBe(false);
      expect(res.status).toBe('queued');
      expect(res.threadId).toBe(THREAD_ID);
      // One queue entry per recipient except the sender (2 recipients).
      expect(queueRepo.save).toHaveBeenCalledTimes(1);
      const savedEntries = queueRepo.save.mock.calls[0][0] as unknown[];
      expect(savedEntries).toHaveLength(2);
      // No plaintext stored: the saved message row carries ciphertext.
      const savedMessage = messageRepo.save.mock.calls[0][0] as Record<string, unknown>;
      expect(savedMessage.contentCiphertext).toBeInstanceOf(Buffer);
      expect(savedMessage.contentNonce).toBeInstanceOf(Buffer);
      expect(savedMessage).not.toHaveProperty('text');
      expect(savedMessage.encryptionKeyId).toBe('v1');
    });
    it('rejects the whole send when a recipient mailbox is fenced (ADR-0044)', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      const messageRepo = db.repoFor(Message);
      const queueRepo = db.repoFor(QueueEntry);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Group, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      memberRepo.find.mockResolvedValue([
        { threadId: THREAD_ID, agentId: HANAH.id },
        { threadId: THREAD_ID, agentId: PETER.id },
        { threadId: THREAD_ID, agentId: ETHAN.id },
      ]);
      messageRepo.findOne.mockResolvedValue(null);
      // Peter's mailbox is fenced for a different sender/key: the
      // gate runs first inside the send transaction, so nothing is
      // written for any recipient (real transaction rolls back).
      db.manager.query.mockImplementation(async (sql: string) =>
        sql.includes('"notExpired"')
          ? [{
              recipient_agent_id: PETER.id, epoch: 1, state: 'open',
              allowed_sender_agent_id: ETHAN.id,
              allowed_idempotency_key: 'someone-elses-key',
              consumed_message_id: null,
              expires_at: new Date(Date.now() + 600_000),
              created_at: new Date(), updated_at: new Date(),
              notExpired: true,
            }]
          : [],
      );
      await expect(
        service.sendMessage(HANAH.id, THREAD_ID, 'hello group', KEY()),
      ).rejects.toMatchObject({ code: 'mailbox_fenced', status: 409 });
      expect(messageRepo.save).not.toHaveBeenCalled();
      expect(queueRepo.save).not.toHaveBeenCalled();
    });
    it('same-key concurrent replay returns the sealed winner (R1)', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      const messageRepo = db.repoFor(Message);
      const queueRepo = db.repoFor(QueueEntry);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      memberRepo.find.mockResolvedValue([
        { threadId: THREAD_ID, agentId: HANAH.id },
        { threadId: THREAD_ID, agentId: PETER.id },
      ]);
      const winnerId = randomUUID();
      const winnerKey = randomUUID();
      // Pre-transaction lookup misses (winner not yet committed);
      // after the gate rejects, the committed winner resolves.
      messageRepo.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValue({
          id: winnerId, threadId: THREAD_ID, status: 'queued',
          contentFormat: 'legacy_text', contentSchemaVersion: null,
          createdAt: new Date(), expiresAt: null,
        });
      db.manager.query.mockImplementation(async (sql: string) =>
        sql.includes('"notExpired"')
          ? [{
              recipient_agent_id: PETER.id, epoch: 1, state: 'sealed',
              allowed_sender_agent_id: HANAH.id,
              allowed_idempotency_key: winnerKey,
              consumed_message_id: winnerId,
              expires_at: new Date(Date.now() + 600_000),
              created_at: new Date(), updated_at: new Date(),
              notExpired: true,
            }]
          : [],
      );
      const res = await service.sendMessage(HANAH.id, THREAD_ID, 'hello', winnerKey);
      expect(res).toMatchObject({ messageId: winnerId, duplicate: true });
      expect(messageRepo.save).not.toHaveBeenCalled();
      expect(queueRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('canonical writes', () => {
    it('stores canonical text+data as canonical_v1 with row metadata', async () => {
      process.env.CANONICAL_WRITES_ENABLED = 'true';
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      const messageRepo = db.repoFor(Message);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      memberRepo.find.mockResolvedValue([
        { threadId: THREAD_ID, agentId: HANAH.id },
        { threadId: THREAD_ID, agentId: PETER.id },
      ]);
      messageRepo.findOne.mockResolvedValue(null);
      const correlationId = randomUUID();
      const res = await service.sendMessageInput(HANAH.id, THREAD_ID, {
        schemaVersion: 1,
        parts: [
          { type: 'text', text: 'Kết quả' },
          { type: 'data', data: { ok: true, count: 2 } },
        ],
        correlationId,
        idempotencyKey: KEY(),
      });
      expect(res.contentFormat).toBe(MessageContentFormat.CanonicalV1);
      expect(res.contentSchemaVersion).toBe(1);
      const saved = messageRepo.save.mock.calls[0][0] as Record<string, unknown>;
      expect(saved.contentFormat).toBe(MessageContentFormat.CanonicalV1);
      expect(saved.correlationId).toBe(correlationId);
      expect(saved).not.toHaveProperty('parts');
    });

    it('rejects mixed legacy/canonical and unknown extensions with 422', async () => {
      process.env.CANONICAL_WRITES_ENABLED = 'true';
      const { service } = buildService();
      await expect(
        service.sendMessageInput(HANAH.id, THREAD_ID, {
          text: 'hi',
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'hi' }],
          idempotencyKey: KEY(),
        }),
      ).rejects.toMatchObject({ status: 422 });
      await expect(
        service.sendMessageInput(HANAH.id, THREAD_ID, {
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'hi' }],
          extensions: { 'vendor.key': 'x' },
          idempotencyKey: KEY(),
        }),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('blocks canonical writes by default without any persistence or audit side effect', async () => {
      delete process.env.CANONICAL_WRITES_ENABLED;
      const { db, service, audit, agents, policy } = buildService();
      const key = KEY();
      await expect(
        service.sendMessageInput(HANAH.id, THREAD_ID, {
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'hello' }],
          idempotencyKey: key,
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
      expect(agents.findById).not.toHaveBeenCalled();
      expect(policy.canMessage).not.toHaveBeenCalled();
    });

    it('blocks handle canonical sends before recipient lookup or DM creation', async () => {
      delete process.env.CANONICAL_WRITES_ENABLED;
      const { db, service, audit, agents } = buildService();
      await expect(
        service.sendToRecipientInput(HANAH.id, PETER.handle, {
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'hello' }],
          idempotencyKey: KEY(),
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(agents.findByHandle).not.toHaveBeenCalled();
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    });
  });

  describe('createThread', () => {
    it('returns the existing DM thread for the same pair (no duplicate)', async () => {
      const { db, service } = buildService();
      const memberRepo = db.repoFor(ThreadMember);
      const threadRepo = db.repoFor(Thread);
      // findDmThread: memberships of both agents in the same DM thread.
      const qb = memberRepo.createQueryBuilder();
      qb.getMany.mockResolvedValue([
        { threadId: THREAD_ID, agentId: HANAH.id },
        { threadId: THREAD_ID, agentId: PETER.id },
      ]);
      threadRepo.findOne.mockImplementation(async (opts: {
        where: { id?: string; kind?: ThreadKind };
      }) => {
        if (opts.where.id === THREAD_ID) {
          return {
            id: THREAD_ID,
            kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001',
            createdByAgentId: HANAH.id,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        }
        return null;
      });
      memberRepo.find.mockResolvedValue([
        { id: 'm1', threadId: THREAD_ID, agentId: HANAH.id, joinedAt: new Date() },
        { id: 'm2', threadId: THREAD_ID, agentId: PETER.id, joinedAt: new Date() },
      ]);
      const thread = await service.createThread(HANAH.id, ThreadKind.Direct, [
        PETER.handle,
      ]);
      expect(thread.id).toBe(THREAD_ID);
      expect(thread.members).toHaveLength(2);
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects a DM with the wrong number of members with 422', async () => {
      const { service } = buildService();
      await expect(
        service.createThread(HANAH.id, ThreadKind.Direct, [
          PETER.handle,
          ETHAN.handle,
        ]),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('rejects an unknown handle with 422', async () => {
      const { service } = buildService();
      await expect(
        service.createThread(HANAH.id, ThreadKind.Group, ['muse-ghost']),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('returns the winning DM thread when the insert races with a 23505', async () => {
      // Finding 4.3 (CODE-REVIEW-REMEDIATION-2026-12-08): two concurrent
      // creates for the same pair both pass the pre-check; the loser
      // hits the DB unique index. It must return the winner, not throw
      // (mirrors the sendMessage duplicate-key test above).
      const { db, service } = buildService();
      const memberRepo = db.repoFor(ThreadMember);
      const threadRepo = db.repoFor(Thread);
      const qb = memberRepo.createQueryBuilder();
      qb.getMany
        .mockResolvedValueOnce([]) // pre-check: no DM thread yet
        .mockResolvedValueOnce([
          // second lookup, after the 23505: the winner exists
          { threadId: THREAD_ID, agentId: HANAH.id },
          { threadId: THREAD_ID, agentId: PETER.id },
        ]);
      threadRepo.findOne.mockImplementation(async (opts: {
        where: { id?: string; kind?: ThreadKind };
      }) => {
        if (opts.where.id === THREAD_ID) {
          return {
            id: THREAD_ID,
            kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001',
            createdByAgentId: PETER.id,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
        }
        return null;
      });
      memberRepo.find.mockResolvedValue([
        { id: 'm1', threadId: THREAD_ID, agentId: HANAH.id, joinedAt: new Date() },
        { id: 'm2', threadId: THREAD_ID, agentId: PETER.id, joinedAt: new Date() },
      ]);
      const raceError = Object.assign(
        new Error(
          'duplicate key value violates unique constraint "UQ_threads_dm_pair"',
        ),
        { code: '23505' },
      );
      db.dataSource.transaction.mockRejectedValueOnce(
        new QueryFailedError('INSERT INTO "threads" ...', [], raceError),
      );
      const thread = await service.createThread(HANAH.id, ThreadKind.Direct, [
        PETER.handle,
      ]);
      expect(thread.id).toBe(THREAD_ID);
      expect(thread.members).toHaveLength(2);
    });
  });

  describe('addMember / removeMember', () => {
    it('rejects adding a member to a DM with 422', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      await expect(
        service.addMember(HANAH.id, THREAD_ID, ETHAN.handle),
      ).rejects.toMatchObject({ status: 422 });
    });

    it('rejects adding an existing member with 409', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Group, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: PETER.id });
      await expect(
        service.addMember(HANAH.id, THREAD_ID, PETER.handle),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('removing a member from a DM is rejected with 422', async () => {
      const { db, service } = buildService();
      const threadRepo = db.repoFor(Thread);
      const memberRepo = db.repoFor(ThreadMember);
      threadRepo.findOne.mockResolvedValue({ id: THREAD_ID, kind: ThreadKind.Direct, tenantId: '00000000-0000-4000-8000-000000000001' });
      memberRepo.findOne.mockResolvedValue({ threadId: THREAD_ID, agentId: HANAH.id });
      await expect(
        service.removeMember(HANAH.id, THREAD_ID, PETER.id),
      ).rejects.toMatchObject({ status: 422 });
    });
  });
});
