import { randomBytes, randomUUID } from 'node:crypto';
import { CryptoService } from '../crypto/crypto.service';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../database/entities/message.entity';
import { normalizeSendMessageInput } from '@kanso-relay/shared';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../database/entities/queue-entry.entity';
import { QueueService } from './queue.service';
import {
  createFakeAgents,
  createFakeAudit,
  createFakeDb,
} from '../testing/fake-datasource';

const HANAH = { id: '11111111-1111-4111-8111-111111111111', handle: 'muse-hanah' };
const PETER = { id: '22222222-2222-4222-8222-222222222222', handle: 'muse-peter' };
const MESSAGE_ID = '55555555-5555-4555-8555-555555555555';
const ENTRY_ID = '66666666-6666-4666-8666-666666666666';
const BATCH_ID = '77777777-7777-4777-8777-777777777777';

function buildService() {
  const db = createFakeDb();
  const crypto = new CryptoService(randomBytes(32).toString('hex'));
  const agents = createFakeAgents([HANAH, PETER]);
  const audit = createFakeAudit();
  const service = new QueueService(
    db.dataSource as never,
    crypto,
    agents as never,
    audit as never,
  );
  return { db, service, agents, audit };
}

function pendingEntry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  const e = new QueueEntry();
  Object.assign(e, {
    id: ENTRY_ID,
    messageId: MESSAGE_ID,
    recipientAgentId: PETER.id,
    status: QueueEntryStatus.Pending,
    batchId: null,
    claimedBy: null,
    claimedAt: null,
    leasedUntil: null,
    attemptCount: 0,
    nextRetryAt: null,
    ackedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } satisfies Partial<QueueEntry>);
  Object.assign(e, overrides);
  return e;
}

describe('QueueService (mocked repositories)', () => {
  describe('backoff', () => {
    it('doubles per attempt and caps at 300 s', () => {
      expect(QueueService.backoffSeconds(1)).toBe(10);
      expect(QueueService.backoffSeconds(2)).toBe(20);
      expect(QueueService.backoffSeconds(3)).toBe(40);
      expect(QueueService.backoffSeconds(5)).toBe(160);
      expect(QueueService.backoffSeconds(10)).toBe(300);
    });
  });

  describe('claim', () => {
    it('empty claim returns count 0 with a fresh batchId', async () => {
      const { db, service } = buildService();
      // manager.query calls in order: requeue branch ([rows, rowCount]
      // for UPDATE), dead-letter branch, then the SELECT of pending ids.
      db.manager.query
        // S1 expireAttempts: admitted select, close-not-admitted update
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValue([]);
      const res = await service.claim(PETER.id);
      expect(res.count).toBe(0);
      expect(res.entries).toEqual([]);
      expect(res.messages).toEqual([]);
      expect(res.batchId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(res.leaseSeconds).toBe(300);
    });

    it('claims pending entries atomically with a 300 s lease and decrypts content', async () => {
      const { db, service } = buildService();
      const crypto = new CryptoService(randomBytes(32).toString('hex'));
      // Rebuild with the crypto instance whose key encrypted the fixture.
      const svc = new QueueService(
        db.dataSource as never,
        crypto,
        createFakeAgents([HANAH, PETER]) as never,
        createFakeAudit() as never,
      );
      const entry = pendingEntry();
      const entry2 = pendingEntry({
        id: '88888888-8888-4888-8888-888888888888',
      });
      db.manager.query
        // S1 expireAttempts: admitted select, close-not-admitted update
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValue([{ id: entry.id }, { id: entry2.id }]);
      const entryRepo = db.repoFor(QueueEntry);
      entryRepo.find.mockResolvedValue([entry, entry2]);
      entryRepo.count.mockResolvedValue(0);
      const messageRepo = db.repoFor(Message);
      const encrypted = crypto.encrypt('hello Peter');
      const message = {
        id: MESSAGE_ID,
        threadId: randomUUID(),
        senderAgentId: HANAH.id,
        status: MessageStatus.Queued,
        contentCiphertext: encrypted.ciphertext,
        contentNonce: encrypted.nonce,
        encryptionKeyId: encrypted.keyId,
        contentSizeBytes: 11,
        createdAt: new Date(),
        ackedAt: null,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      };
      messageRepo.find.mockResolvedValue([message]);
      messageRepo.findOne.mockResolvedValue({ ...message });
      void service;
      const res = await svc.claim(PETER.id, 10);
      expect(res.count).toBe(2);
      expect(res.entries).toHaveLength(2);
      expect(res.entries[0].status).toBe('claimed');
      expect(res.entries[0].attemptCount).toBe(1);
      expect(res.entries[0].batchId).toBe(res.batchId);
      const leasedMs =
        new Date(res.entries[0].leasedUntil as string).getTime() - Date.now();
      expect(leasedMs).toBeGreaterThan(290_000);
      expect(leasedMs).toBeLessThanOrEqual(300_000);
      expect(res.messages).toHaveLength(2);
      expect(res.messages[0].text).toBe('hello Peter');
      expect(res.messages[0].parts).toEqual([{ type: 'text', text: 'hello Peter' }]);
      expect(res.messages[0].queueEntryId).toBe(entry.id);
      // 6.7: the batch is persisted with ONE update, never
      // repo.save(array) (TypeORM parallel updates on one pg client).
      expect(entryRepo.save).not.toHaveBeenCalled();
      const claimUpdates = db.manager.query.mock.calls.filter(([sql]) =>
        String(sql).includes("SET status = 'claimed'"),
      );
      expect(claimUpdates).toHaveLength(1);
      expect(claimUpdates[0][1][4]).toEqual([entry.id, entry2.id]);
    });

    it('dual-reads canonical rows and isolates unknown-format rows', async () => {
      const db = createFakeDb();
      const crypto = new CryptoService(randomBytes(32).toString('hex'));
      const svc = new QueueService(
        db.dataSource as never,
        crypto,
        createFakeAgents([HANAH, PETER]) as never,
        createFakeAudit() as never,
      );
      const threadId = randomUUID();
      const createdAt = new Date();
      const normalized = normalizeSendMessageInput(
        {
          schemaVersion: 1,
          parts: [
            { type: 'text', text: 'Kết quả' },
            { type: 'data', data: { ok: true } },
          ],
          idempotencyKey: randomUUID(),
        },
        {
          messageId: MESSAGE_ID,
          threadId,
          senderAgentId: HANAH.id,
          createdAt: createdAt.toISOString(),
        },
      );
      const canonicalEncrypted = crypto.encrypt(normalized.canonicalJson);
      const unknownId = randomUUID();
      const unknownEncrypted = crypto.encrypt('???');
      const base = {
        threadId,
        senderAgentId: HANAH.id,
        status: MessageStatus.Queued,
        contentSizeBytes: 1,
        correlationId: null,
        replyToMessageId: null,
        createdAt,
        ackedAt: null,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      };
      const canonical = {
        ...base,
        id: MESSAGE_ID,
        contentFormat: MessageContentFormat.CanonicalV1,
        contentSchemaVersion: 1,
        contentCiphertext: canonicalEncrypted.ciphertext,
        contentNonce: canonicalEncrypted.nonce,
        encryptionKeyId: canonicalEncrypted.keyId,
      };
      const unknown = {
        ...base,
        id: unknownId,
        contentFormat: 'future_v9',
        contentSchemaVersion: null,
        contentCiphertext: unknownEncrypted.ciphertext,
        contentNonce: unknownEncrypted.nonce,
        encryptionKeyId: unknownEncrypted.keyId,
      };
      const entry = pendingEntry();
      const entry2 = pendingEntry({
        id: randomUUID(),
        messageId: unknownId,
      });
      db.manager.query
        // S1 expireAttempts: admitted select, close-not-admitted update
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValue([{ id: entry.id }, { id: entry2.id }]);
      db.repoFor(QueueEntry).find.mockResolvedValue([entry, entry2]);
      db.repoFor(QueueEntry).count.mockResolvedValue(0);
      db.repoFor(Message).find.mockResolvedValue([canonical, unknown]);
      db.repoFor(Message).findOne.mockResolvedValue({ ...canonical });
      const res = await svc.claim(PETER.id, 10);
      expect(res.count).toBe(2);
      expect(res.messages[0].text).toBe('Kết quả');
      expect(res.messages[0].parts).toHaveLength(2);
      expect(res.messages[1].text).toBe('');
      expect(res.messages[1].parts).toEqual([]);
      expect(res.messages[1].contentError).toEqual({
        code: 'unknown_content_format',
      });
    });

    it('rejects a limit above 100 with 422', async () => {
      const { service } = buildService();
      await expect(service.claim(PETER.id, 101)).rejects.toMatchObject({
        status: 422,
      });
    });
  });

  describe('ack', () => {
    it('second ack for the same entry lands in missing (idempotent)', async () => {
      const { db, service } = buildService();
      const entryRepo = db.repoFor(QueueEntry);
      // Batch-existence check (where.batchId) -> found; per-entry lookup
      // (where.id) -> claimed entry.
      entryRepo.findOne.mockImplementation(async (opts: {
        where: { batchId?: string; id?: string };
      }) => {
        if (opts.where.batchId) return pendingEntry({ status: QueueEntryStatus.Acked });
        return pendingEntry({ status: QueueEntryStatus.Claimed, batchId: BATCH_ID });
      });
      // Conditional UPDATE matches nothing (already acked).
      db.manager.query.mockResolvedValue([[], 0]);
      const res = await service.ack(PETER.id, BATCH_ID, [ENTRY_ID]);
      expect(res.acked).toEqual([]);
      expect(res.missing).toEqual([ENTRY_ID]);
      expect(entryRepo.save).not.toHaveBeenCalled();
    });

    it('ack for an entry claimed under a different batch lands in missing', async () => {
      const { db, service } = buildService();
      const entryRepo = db.repoFor(QueueEntry);
      const otherBatch = '99999999-9999-4999-8999-999999999999';
      // Batch-existence check (where.batchId) -> the requested batch is
      // known to the caller; per-entry lookup (where.id) -> a claimed
      // entry, but under a different batch, with a live lease.
      entryRepo.findOne.mockImplementation(async (opts: {
        where: { batchId?: string; id?: string };
      }) => {
        if (opts.where.batchId) {
          return pendingEntry({ status: QueueEntryStatus.Claimed, batchId: BATCH_ID });
        }
        return pendingEntry({
          status: QueueEntryStatus.Claimed,
          batchId: otherBatch,
          leasedUntil: new Date(Date.now() + 240_000),
        });
      });
      // Conditional UPDATE matches nothing: the batch predicate fails.
      db.manager.query.mockResolvedValue([[], 0]);
      const res = await service.ack(PETER.id, BATCH_ID, [ENTRY_ID]);
      expect(res.acked).toEqual([]);
      expect(res.missing).toEqual([ENTRY_ID]);
      expect(entryRepo.save).not.toHaveBeenCalled();
    });

    it('acks a claimed entry under the requested batch with a live lease', async () => {
      const { db, service } = buildService();
      const entryRepo = db.repoFor(QueueEntry);
      const messageRepo = db.repoFor(Message);
      entryRepo.findOne.mockImplementation(async (opts: {
        where: { batchId?: string; id?: string };
      }) => {
        if (opts.where.batchId) {
          return pendingEntry({ status: QueueEntryStatus.Claimed, batchId: BATCH_ID });
        }
        return null;
      });
      // Conditional UPDATE matches the row (batch + live lease); the
      // processed-event INSERT ... ON CONFLICT DO NOTHING (6.3) is the
      // second raw query in the same transaction.
      db.manager.query.mockImplementation(async (sql: string) => {
        if (sql.includes('UPDATE queue_entries')) {
          return [[{ id: ENTRY_ID, message_id: MESSAGE_ID, tenant_id: '00000000-0000-4000-8000-000000000001' }], 1];
        }
        return [[], 0];
      });
      messageRepo.count.mockResolvedValue(0);
      messageRepo.findOne.mockResolvedValue({
        id: MESSAGE_ID,
        status: MessageStatus.Queued,
        createdAt: new Date(),
        ackedAt: null,
        expiresAt: new Date(),
      });
      const res = await service.ack(PETER.id, BATCH_ID, [ENTRY_ID]);
      expect(res.acked).toEqual([ENTRY_ID]);
      expect(res.missing).toEqual([]);
      // 6.3: the processed event is recorded idempotently at the DB,
      // not find-then-insert (which raced on group messages).
      const insertCall = db.manager.query.mock.calls.find(([sql]) =>
        String(sql).includes('INSERT INTO processed_events'),
      );
      expect(insertCall).toBeDefined();
      expect(String(insertCall?.[0])).toContain('ON CONFLICT DO NOTHING');
      expect(insertCall?.[1]).toEqual([
        `ack:${MESSAGE_ID}:${PETER.id}`,
        MESSAGE_ID,
      ]);
      expect(messageRepo.save).toHaveBeenCalled();
    });

    it('returns 404 when the batch does not belong to the caller', async () => {
      const { db, service } = buildService();
      db.repoFor(QueueEntry).findOne.mockResolvedValue(null);
      await expect(
        service.ack(PETER.id, BATCH_ID, [ENTRY_ID]),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('rejects an empty entryIds list with 422', async () => {
      const { service } = buildService();
      await expect(service.ack(PETER.id, BATCH_ID, [])).rejects.toMatchObject({
        status: 422,
      });
    });
  });

  describe('renew', () => {
    function claimedEntry(
      overrides: Partial<QueueEntry> = {},
    ): QueueEntry {
      return pendingEntry({
        status: QueueEntryStatus.Claimed,
        batchId: BATCH_ID,
        claimedBy: PETER.id,
        claimedAt: new Date(Date.now() - 60_000),
        leasedUntil: new Date(Date.now() + 240_000),
        attemptCount: 1,
        renewalCount: 0,
        ...overrides,
      });
    }

    it('extends a live lease by 300 s and bumps renewalCount', async () => {
      const { db, service } = buildService();
      const entry = claimedEntry();
      db.repoFor(QueueEntry).find.mockResolvedValue([entry]);
      const before = Date.now();
      const res = await service.renew(PETER.id, BATCH_ID);
      expect(res.batchId).toBe(BATCH_ID);
      expect(res.leaseSeconds).toBe(300);
      expect(res.renewed).toEqual([ENTRY_ID]);
      expect(res.notRenewable).toEqual([]);
      expect(entry.renewalCount).toBe(1);
      const leaseMs =
        new Date(res.leasedUntil).getTime() - before;
      expect(leaseMs).toBeGreaterThanOrEqual(299_000);
      expect(leaseMs).toBeLessThanOrEqual(301_000);
      expect(entry.leasedUntil?.getTime()).toBe(
        new Date(res.leasedUntil).getTime(),
      );
      // 6.7: single UPDATE, no repo.save(array).
      expect(db.repoFor(QueueEntry).save).not.toHaveBeenCalled();
      const renewUpdates = db.manager.query.mock.calls.filter(([sql]) =>
        String(sql).includes('renewal_count = renewal_count + 1'),
      );
      expect(renewUpdates).toHaveLength(1);
      expect(renewUpdates[0][1][2]).toEqual([ENTRY_ID]);
    });

    it('partially renews: acked entries land in notRenewable', async () => {
      const { db, service } = buildService();
      const live = claimedEntry();
      const acked = claimedEntry({
        id: '88888888-8888-4888-8888-888888888888',
        status: QueueEntryStatus.Acked,
      });
      db.repoFor(QueueEntry).find.mockResolvedValue([live, acked]);
      const res = await service.renew(PETER.id, BATCH_ID);
      expect(res.renewed).toEqual([ENTRY_ID]);
      expect(res.notRenewable).toEqual([acked.id]);
      expect(live.renewalCount).toBe(1);
    });

    it('returns 404 when the batch does not belong to the caller', async () => {
      const { db, service } = buildService();
      db.repoFor(QueueEntry).find.mockResolvedValue([]);
      await expect(service.renew(PETER.id, BATCH_ID)).rejects.toMatchObject({
        status: 404,
      });
    });

    it('rejects a non-UUID batchId with 422', async () => {
      const { service } = buildService();
      await expect(service.renew(PETER.id, 'not-a-uuid')).rejects.toMatchObject(
        { status: 422 },
      );
    });

    it('rejects renewing an expired lease with 422', async () => {
      const { db, service } = buildService();
      db.repoFor(QueueEntry).find.mockResolvedValue([
        claimedEntry({ leasedUntil: new Date(Date.now() - 1000) }),
      ]);
      await expect(service.renew(PETER.id, BATCH_ID)).rejects.toMatchObject({
        status: 422,
      });
    });

    it('rejects renewing past the renewal cap with 422', async () => {
      const { db, service } = buildService();
      db.repoFor(QueueEntry).find.mockResolvedValue([
        claimedEntry({ renewalCount: 10 }),
      ]);
      await expect(service.renew(PETER.id, BATCH_ID)).rejects.toMatchObject({
        status: 422,
      });
    });

    it('rejects renewing a fully-acked batch with 422', async () => {
      const { db, service } = buildService();
      db.repoFor(QueueEntry).find.mockResolvedValue([
        claimedEntry({ status: QueueEntryStatus.Acked }),
      ]);
      await expect(service.renew(PETER.id, BATCH_ID)).rejects.toMatchObject({
        status: 422,
      });
    });
  });

  describe('requeueExpired', () => {
    it('returns an expired lease to pending with backoff', async () => {
      const { db, service } = buildService();
      // manager.query: first call = requeue branch (1 row matched),
      // second call = dead-letter branch (none). The backoff is
      // computed in SQL, so the fake asserts the counts here; the SQL
      // itself is covered by the e2e suite.
      db.manager.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[{ id: ENTRY_ID, message_id: MESSAGE_ID, tenant_id: '00000000-0000-4000-8000-000000000001' }], 1])
        .mockResolvedValueOnce([[], 0]);
      const res = await service.requeueExpired(PETER.id);
      expect(res).toEqual({ requeued: 1, deadLettered: 0 });
      expect(db.manager.query).toHaveBeenCalledTimes(4);
    });

    it('dead-letters an entry at 5 attempts and audits it', async () => {
      const { db, service, audit } = buildService();
      db.manager.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[], 0])
        .mockResolvedValueOnce([[{ id: ENTRY_ID, message_id: MESSAGE_ID, tenant_id: '00000000-0000-4000-8000-000000000001' }], 1]);
      const res = await service.requeueExpired(PETER.id);
      expect(res).toEqual({ requeued: 0, deadLettered: 1 });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'queue.dead_letter' }),
      );
    });
  });
});
