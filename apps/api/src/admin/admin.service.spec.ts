/**
 * AdminService — break-glass atomicity (CODE-REVIEW-REMEDIATION-2026-12-08,
 * finding 4.4: purge and audit were not atomic).
 *
 * Regression tests for the atomicity defect:
 * - purgeMessage used to DELETE the message first and write the audit row
 *   afterwards, outside any transaction — an audit failure left the message
 *   gone with no audit record.
 * - inspectMessage used to decrypt and return content BEFORE writing the
 *   audit row — a successful disclosure could exist with no audit record.
 *
 * The fix wraps both operations in `DataSource.transaction(...)` and writes
 * the audit row FIRST via the manager-aware `AuditService.record()`, so a
 * failure at any point rolls back both sides.
 *
 * The DataSource here is a fake with real transaction semantics: it
 * snapshots the message store on entry and restores it when the callback
 * throws, which is exactly the rollback a real transaction provides.
 */
import { AdminService } from './admin.service';
import type { AuditService } from '../audit/audit.service';
import type { AgentsService } from '../agents/agents.service';
import type { CryptoService } from '../crypto/crypto.service';
import type { RetentionService } from '../retention/retention.service';
import { Message, MessageStatus } from '../database/entities/message.entity';
import type { DataSource } from 'typeorm';

describe('AdminService (break-glass atomicity)', () => {
  const actor = { handle: 'muse-hanah', agentId: 'agent-hanah' } as never;
  const messageId = 'msg-1';

  /** Minimal message row: only the fields purge/inspect touch. */
  function makeMessage(): Record<string, unknown> {
    return {
      id: messageId,
      threadId: 'thread-1',
      senderAgentId: 'agent-peter',
      status: MessageStatus.Queued,
      contentSizeBytes: 12,
      contentCiphertext: Buffer.from('cipher'),
      contentNonce: Buffer.from('nonce1234567'),
      encryptionKeyId: 'v1',
      createdAt: new Date('2026-12-08T00:00:00.000Z'),
      ackedAt: null,
      expiresAt: new Date('2026-12-15T00:00:00.000Z'),
    };
  }

  function setup() {
    const calls: string[] = [];
    const store = new Map<string, Record<string, unknown>>([
      [messageId, makeMessage()],
    ]);

    const messageRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: string } }) =>
        (store.get(where.id) as never) ?? null,
      ),
      delete: jest.fn(async ({ id }: { id: string }) => {
        calls.push('delete');
        store.delete(id);
        return { affected: 1 };
      }),
    };
    const queueRepo = {
      find: jest.fn(async () => []),
    };
    const manager = {
      getRepository: jest.fn((entity: unknown) =>
        entity === Message ? messageRepo : queueRepo,
      ),
    };
    /** Fake DataSource with snapshot/restore transaction semantics. */
    const dataSource = {
      getRepository: jest.fn((entity: unknown) =>
        entity === Message ? messageRepo : queueRepo,
      ),
      transaction: jest.fn(async <T>(cb: (m: unknown) => Promise<T>): Promise<T> => {
        const snapshot = new Map(store);
        try {
          return await cb(manager);
        } catch (err) {
          store.clear();
          for (const [k, v] of snapshot) store.set(k, v);
          throw err;
        }
      }),
    };
    const audit = {
      record: jest.fn(async () => {
        calls.push('audit');
        return { id: 'audit-1' };
      }),
    };
    const crypto = {
      decrypt: jest.fn(() => {
        calls.push('decrypt');
        return 'Sensitive draft, please delete.';
      }),
    };
    const agents = {
      findById: jest.fn(async () => ({ handle: 'muse-peter' })),
    };
    // 5th constructor dependency added by the 4.5 retention merge
    // (runRetention); unused by purge/inspect, stubbed here.
    const retention = {
      runOnce: jest.fn(async () => ({
        marked: 0,
        purgedExpired: 0,
        purgedAcked: 0,
        purgedDeadLetter: 0,
      })),
    };
    const service = new AdminService(
      dataSource as unknown as DataSource,
      crypto as unknown as CryptoService,
      audit as unknown as AuditService,
      agents as unknown as AgentsService,
      retention as unknown as RetentionService,
    );
    return { service, calls, store, audit, crypto, dataSource, messageRepo };
  }

  describe('purgeMessage', () => {
    it('audit failure: throws AND the message row still exists (rollback)', async () => {
      const { service, store, audit } = setup();
      audit.record.mockRejectedValueOnce(new Error('audit write failed'));
      await expect(
        service.purgeMessage(messageId, 'Owner requested deletion', actor),
      ).rejects.toThrow('audit write failed');
      expect(store.has(messageId)).toBe(true);
    });

    it('writes the audit row BEFORE deleting the message', async () => {
      const { service, calls, store } = setup();
      await service.purgeMessage(messageId, 'Owner requested deletion', actor);
      expect(calls).toEqual(['audit', 'delete']);
      expect(store.has(messageId)).toBe(false);
    });

    it('happy path: message deleted AND message.purge audit row written', async () => {
      const { service, store, audit } = setup();
      const result = await service.purgeMessage(
        messageId,
        'Owner requested deletion',
        actor,
      );
      expect(result).toEqual({ purged: true, messageId });
      expect(store.has(messageId)).toBe(false);
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'message.purge',
          targetType: 'message',
          targetId: messageId,
          metadata: { reason: 'Owner requested deletion' },
        }),
        expect.anything(),
      );
    });
  });

  describe('inspectMessage', () => {
    it('audit failure: throws and no content is decrypted or returned', async () => {
      const { service, audit, crypto } = setup();
      audit.record.mockRejectedValueOnce(new Error('audit write failed'));
      await expect(
        service.inspectMessage(messageId, 'Stuck message, need content', actor),
      ).rejects.toThrow('audit write failed');
      expect(crypto.decrypt).not.toHaveBeenCalled();
    });

    it('writes the audit row BEFORE decrypting', async () => {
      const { service, calls } = setup();
      await service.inspectMessage(messageId, 'Stuck message, need content', actor);
      expect(calls).toEqual(['audit', 'decrypt']);
    });

    it('happy path: returns decrypted content AND message.inspect audit row written', async () => {
      const { service, audit } = setup();
      const dto = await service.inspectMessage(
        messageId,
        'Stuck message, need content',
        actor,
      );
      expect(dto.text).toBe('Sensitive draft, please delete.');
      expect(dto.id).toBe(messageId);
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'message.inspect',
          targetType: 'message',
          targetId: messageId,
          metadata: { reason: 'Stuck message, need content' },
        }),
        expect.anything(),
      );
    });
  });
});
