import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { CryptoService } from '../crypto/crypto.service';
import {
  createFakeAgents,
  createFakeAudit,
  createFakeDb,
} from '../testing/fake-datasource';
import { QueueController } from './queue.controller';
import { QueueService } from './queue.service';

/**
 * ADR-0041 shadow summary: passive own-recipient counts.
 * Proves the queue handler performs exactly one SELECT and no
 * mutation: no requeue, no audit write, no repository write, no
 * transaction. (Bearer auth itself may refresh token lastUsedAt,
 * throttled, and audits auth failures — pre-existing auth behaviour
 * outside this handler; see ADR-0041.)
 */
const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '00000000-0000-4000-8000-000000000001';
const SENDER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_SENDER_ID = '33333333-3333-4333-8333-333333333333';
const SNAPSHOT = new Date('2026-12-29T16:00:00.000Z');

function buildService() {
  const db = createFakeDb();
  const audit = createFakeAudit();
  const service = new QueueService(
    db.dataSource as never,
    new CryptoService(randomBytes(32).toString('hex')),
    createFakeAgents([{ id: AGENT_ID, handle: 'muse-hanah' }]) as never,
    audit as never,
  );
  return { db, service, audit };
}

describe('QueueService.shadowSummary', () => {
  it('returns versioned own-recipient counts from one SELECT', async () => {
    const { db, service } = buildService();
    db.dataSource.query.mockResolvedValue([
      { pending: '3', claimed: '1', deadLetter: '2', snapshotAt: SNAPSHOT },
    ]);
    const res = await service.shadowSummary(AGENT_ID, TENANT_ID, [SENDER_ID]);
    expect(res).toEqual({
      version: 1,
      senderAgentIds: [SENDER_ID],
      snapshotAt: '2026-12-29T16:00:00.000Z',
      counts: { pending: 3, claimed: 1, deadLetter: 2 },
    });
    expect(db.dataSource.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.dataSource.query.mock.calls[0];
    expect(sql.trimStart()).toMatch(/^SELECT\b/);
    expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
    expect(sql).toContain('recipient_agent_id = $1');
    expect(sql).toContain('tenant_id = $2');
    expect(sql).toContain('sender_agent_id = ANY($3::uuid[])');
    expect(params).toEqual([AGENT_ID, TENANT_ID, [SENDER_ID]]);
  });

  it('performs no mutation: no requeue/audit/repo write/transaction', async () => {
    const { db, service, audit } = buildService();
    db.dataSource.query.mockResolvedValue([
      { pending: '0', claimed: '0', deadLetter: '0', snapshotAt: SNAPSHOT },
    ]);
    const requeue = jest.spyOn(service, 'requeueExpired');
    await service.shadowSummary(AGENT_ID, TENANT_ID, [SENDER_ID, OTHER_SENDER_ID]);
    expect(requeue).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
    expect(db.dataSource.transaction).not.toHaveBeenCalled();
    expect(db.manager.query).not.toHaveBeenCalled();
    for (const repo of db.repos.values()) {
      expect(repo.save).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    }
    // The only statement issued is the summary SELECT.
    const statements = db.dataSource.query.mock.calls.map((c) => String(c[0]));
    expect(statements).toHaveLength(1);
    expect(statements[0]).not.toMatch(/queue_entries\s+SET/i);
  });
});

describe('QueueController.shadowSummary', () => {
  const agent = {
    agentId: AGENT_ID,
    tenantId: TENANT_ID,
    handle: 'muse-hanah',
  } as never;

  it('derives recipient+tenant from token, requires sender allowlist', async () => {
    const queue = { shadowSummary: jest.fn(async () => ({ version: 1 })) };
    const c = new QueueController(queue as never);
    await c.shadowSummary(agent, { senderId: SENDER_ID });
    expect(queue.shadowSummary).toHaveBeenCalledWith(AGENT_ID, TENANT_ID, [SENDER_ID]);
  });

  it('rejects missing/duplicate/invalid sender and other query keys', () => {
    const queue = { shadowSummary: jest.fn() };
    const c = new QueueController(queue as never);
    for (const query of [
      {},
      { senderId: [SENDER_ID, SENDER_ID] },
      { senderId: 'not-a-uuid' },
      { senderId: SENDER_ID, recipientAgentId: OTHER_SENDER_ID },
      { recipientHandle: 'muse-peter' },
      { tenantId: TENANT_ID },
      { limit: '1' },
    ]) {
      expect(() => c.shadowSummary(agent, query)).toThrow(
        expect.objectContaining({ code: 'VALIDATION_ERROR' }),
      );
    }
    expect(queue.shadowSummary).not.toHaveBeenCalled();
  });

  it('is behind the same bearer + reject-viewer guards as /queue', () => {
    // Guard metadata is class-level on QueueController
    // (BearerAuthGuard, RejectViewerGuard): unauthenticated and
    // viewer-token callers never reach the handler.
    const guards = Reflect.getMetadata('__guards__', QueueController) ?? [];
    expect(guards.map((g: { name: string }) => g.name)).toEqual([
      'BearerAuthGuard',
      'RejectViewerGuard',
    ]);
  });
});
