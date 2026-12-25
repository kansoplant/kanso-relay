import './test-env';
import { DataSource } from 'typeorm';
import { ActivityService } from '../src/activity/activity.service';
import { Agent } from '../src/database/entities/agent.entity';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import { HumanThreadGrant } from '../src/database/entities/human-thread-grant.entity';
import { Message } from '../src/database/entities/message.entity';
import { MessageDispositionRecord } from '../src/database/entities/message-disposition.entity';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../src/database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
import { ThreadMember } from '../src/database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../src/database/entities/viewer-thread-grant.entity';
import { HumanViewerService } from '../src/viewer/human-viewer.service';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

const ORG = '00000000-0000-4000-8000-000000000001';
const CUTOFF = new Date('2026-12-20T00:00:00Z');
const ROWS = 205; // > the 200-row cap on every capped source
const id = (prefix: string, i: number) =>
  `00000000-0000-4000-8000-${prefix}${String(i).padStart(11, '0')}`;
/** Ids a deterministic capped selection must keep: highest 200. */
const kept = (prefix: string) =>
  Array.from({ length: 200 }, (_, i) => id(prefix, ROWS - 1 - i)).sort();

/**
 * Codex PR #53 P2 regression (real PostgreSQL repositories):
 * deterministic ordering must apply BEFORE each capped source-row
 * selection. With >200 rows sharing the cutoff timestamp, a
 * timestamp-only ORDER BY ... LIMIT lets PostgreSQL return an
 * arbitrary tied subset, so Activity pages repeat/omit events.
 * Every capped source (human grants, messages, queue,
 * membership audit) is seeded past its cap at one timestamp and
 * must select exactly the id-DESC top 200, repeatably.
 */
describe('human Activity capped-source ordering (integration, real PostgreSQL)', () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = await resetTestDb();
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('selects the same top-200 tied subset from every capped source', async () => {
    const agents = ds.getRepository(Agent);
    const agent = await agents.save(agents.create({
      tenantId: ORG, handle: 'ordering-agent', displayName: 'Ordering',
    }));
    const threads = ds.getRepository(Thread);
    const thread = await threads.save(threads.create({
      tenantId: ORG, kind: ThreadKind.Group, createdByAgentId: agent.id,
    }));
    await ds.query(
      `INSERT INTO organization_members (organization_id, user_id, role)
       VALUES ($1, 'owner-user', 'owner')`, [ORG]);

    // Human grants: revoked rows, so one user may hold >200
    // (the active-grant partial unique index does not apply).
    const grants = ds.getRepository(HumanThreadGrant);
    await grants.insert(Array.from({ length: ROWS }, (_, i) => ({
      id: id('a', i), organizationId: ORG, userId: 'owner-user',
      threadId: thread.id, grantedByUserId: null, expiresAt: null,
      reason: 'ordering regression', revokedAt: CUTOFF,
      revokedByUserId: null,
    })));
    const messages = ds.getRepository(Message);
    await messages.insert(Array.from({ length: ROWS }, (_, i) => ({
      id: id('b', i), tenantId: ORG, threadId: thread.id,
      senderAgentId: agent.id, idempotencyKey: `ordering-${i}`,
      contentCiphertext: Buffer.from('x'), contentNonce: Buffer.alloc(12),
      encryptionKeyId: 'v1', contentSizeBytes: 1,
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    })));
    const queue = ds.getRepository(QueueEntry);
    await queue.insert(Array.from({ length: ROWS }, (_, i) => ({
      id: id('c', i), tenantId: ORG, messageId: id('b', i),
      recipientAgentId: agent.id, status: QueueEntryStatus.DeadLetter,
    })));
    const auditLogs = ds.getRepository(AuditLog);
    await auditLogs.insert(Array.from({ length: ROWS }, (_, i) => ({
      id: id('d', i), tenantId: ORG, actor: 'system',
      action: 'thread.member_add', targetType: 'thread',
      targetId: thread.id, metadata: { addedAgentId: agent.id },
    })));
    // Pin every capped source to the one cutoff timestamp.
    await ds.query(
      `UPDATE human_thread_grants SET created_at = $1`, [CUTOFF]);
    await ds.query(`UPDATE messages SET created_at = $1`, [CUTOFF]);
    await ds.query(`UPDATE queue_entries SET updated_at = $1`, [CUTOFF]);
    await ds.query(`UPDATE audit_logs SET created_at = $1`, [CUTOFF]);

    const activity = new ActivityService(
      agents, threads, ds.getRepository(ThreadMember), messages, queue,
      ds.getRepository(ViewerThreadGrant), auditLogs,
      ds.getRepository(MessageDispositionRecord),
    );
    const service = new HumanViewerService(
      threads, grants, {} as never, {} as never, {} as never,
      { record: jest.fn().mockResolvedValue(undefined) } as never,
      activity,
    );
    const owner = {
      kind: 'human', userId: 'owner-user', email: 'o@example.test',
      displayName: 'Owner', organizationId: ORG, role: 'owner',
      sessionId: 'sess-1',
    } as never;

    const collect = async () => {
      const events = [];
      for (let offset = 0; ; offset += 100) {
        const page = await service.getActivity(
          owner, 'monitor', thread.id, { limit: '100', offset: String(offset) });
        events.push(...page.data);
        if (events.length >= page.total) return { events, total: page.total };
      }
    };
    const first = await collect();
    const second = await collect();
    expect(second.events).toEqual(first.events);
    // thread.created + 200 per capped source (grants issue+revoke).
    expect(first.total).toBe(1 + 200 * 5);
    expect(first.events).toHaveLength(first.total);

    const objectIds = (eventType: string) => first.events
      .filter((e) => e.eventType === eventType)
      .map((e) => e.objectId).sort();
    expect(objectIds('grant.issued')).toEqual(kept('a'));
    expect(objectIds('grant.revoked')).toEqual(kept('a'));
    expect(objectIds('message.queued')).toEqual(kept('b'));
    // Queue events carry the message id as objectId.
    expect(objectIds('message.dead_letter')).toEqual(kept('b'));
    expect(objectIds('thread.member_added')).toEqual(kept('d'));
  }, 60_000);
});
