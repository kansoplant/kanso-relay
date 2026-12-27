/**
 * Human chat backend (ADR-0033) on simulated rows: human send queues
 * for agent members only, agent reply stays in-thread with no human
 * queue entry, shared retention (expiresAt null), idempotency,
 * membership/tenant/monitor denials, DM reopen and group creation.
 * New-conversation v0.1: thread creation is Owner-only (admin /
 * participant / monitor and demoted memberships create nothing),
 * while participant send inside an existing thread is unchanged.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { CryptoService } from '../crypto/crypto.service';
import { Message } from '../database/entities/message.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import {
  createFakeAgents, createFakeAudit, createFakeDb, createFakePolicy,
} from '../testing/fake-datasource';
import { MessagingService } from './messaging.service';

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const HANAH = { id: '11111111-1111-4111-8111-111111111111', handle: 'muse-hanah' };
const PETER = { id: '22222222-2222-4222-8222-222222222222', handle: 'muse-peter' };
const THREAD_ID = '44444444-4444-4444-8444-444444444444';
const HUMAN = {
  userId: 'user-owner', organizationId: ORG,
  displayName: 'Owner Sim', role: 'owner',
};

function build(
  agents: { id: string; handle: string; tenantId?: string; status?: string }[] =
    [HANAH, PETER],
) {
  const db = createFakeDb();
  const service = new MessagingService(
    db.dataSource as never,
    new CryptoService(randomBytes(32).toString('hex')),
    createFakePolicy(true) as never,
    createFakeAgents(agents as never) as never,
    createFakeAudit() as never,
  );
  db.repoFor(OrganizationMember).findOne.mockResolvedValue({
    organizationId: ORG, userId: HUMAN.userId, role: 'owner', status: 'active',
  });
  db.repoFor(OrganizationMember).find.mockResolvedValue([
    { organizationId: ORG, userId: 'user-two', role: 'participant', status: 'active' },
  ]);
  db.dataSource.query.mockResolvedValue([{ id: 'user-two', name: 'Two Sim' }]);
  return { db, service };
}

function mixedThread(db: ReturnType<typeof createFakeDb>) {
  db.repoFor(Thread).findOne.mockResolvedValue({
    id: THREAD_ID, kind: ThreadKind.Direct, tenantId: ORG,
    createdByAgentId: null, createdByPrincipalKind: 'human',
    createdByHumanUserId: HUMAN.userId,
    createdAt: new Date(), updatedAt: new Date(),
  });
  const members = [
    {
      id: 'm1', threadId: THREAD_ID, tenantId: ORG, principalKind: 'human',
      agentId: null, humanUserId: HUMAN.userId,
      humanDisplayName: 'Owner Sim', joinedAt: new Date(),
    },
    {
      id: 'm2', threadId: THREAD_ID, tenantId: ORG, principalKind: 'agent',
      agentId: HANAH.id, humanUserId: null, humanDisplayName: null,
      joinedAt: new Date(),
    },
  ];
  db.repoFor(ThreadMember).findOne.mockResolvedValue(members[0]);
  db.repoFor(ThreadMember).find.mockResolvedValue(members);
  db.repoFor(Message).findOne.mockResolvedValue(null);
  return members;
}

describe('human chat messaging (simulated)', () => {
  it('human send queues for the agent member, retains shared message', async () => {
    const { db, service } = build();
    mixedThread(db);
    const result = await service.sendHumanMessageInput(HUMAN, THREAD_ID, {
      text: 'hello hanah', idempotencyKey: randomUUID(),
    });
    expect(result.duplicate).toBe(false);
    expect(result.expiresAt).toBeNull();
    expect(result.status).toBe('queued');
    const saved = db.repoFor(Message).save.mock.calls[0][0];
    expect(saved).toMatchObject({
      senderPrincipalKind: 'human',
      senderAgentId: null,
      senderHumanUserId: HUMAN.userId,
      senderDisplayName: 'Owner Sim',
      expiresAt: null,
    });
    expect(saved).not.toHaveProperty('text');
    const entries = db.repoFor(QueueEntry).save.mock.calls[0][0];
    expect(entries).toHaveLength(1);
    expect(entries[0].recipientAgentId).toBe(HANAH.id);
  });

  it('duplicate human idempotency key creates nothing new', async () => {
    const { db, service } = build();
    mixedThread(db);
    db.repoFor(Message).findOne.mockResolvedValue({
      id: 'existing', threadId: THREAD_ID, status: 'queued',
      senderPrincipalKind: 'human', senderHumanUserId: HUMAN.userId,
      createdAt: new Date(), expiresAt: null,
    });
    const result = await service.sendHumanMessageInput(HUMAN, THREAD_ID, {
      text: 'again', idempotencyKey: randomUUID(),
    });
    expect(result.duplicate).toBe(true);
    expect(db.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('non-member and cross-tenant human sends are 404', async () => {
    const { db, service } = build();
    mixedThread(db);
    db.repoFor(ThreadMember).findOne.mockResolvedValue(null);
    await expect(service.sendHumanMessageInput(HUMAN, THREAD_ID, {
      text: 'x', idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404 });

    const second = build();
    mixedThread(second.db);
    second.db.repoFor(Thread).findOne.mockImplementation(
      async ({ where }: { where: { tenantId?: string } }) =>
        where.tenantId === OTHER_ORG
          ? null
          : { id: THREAD_ID, kind: ThreadKind.Direct, tenantId: ORG });
    await expect(second.service.sendHumanMessageInput(
      { ...HUMAN, organizationId: OTHER_ORG }, THREAD_ID,
      { text: 'x', idempotencyKey: randomUUID() },
    )).rejects.toMatchObject({ status: 404 });
  });

  it('monitor role and locked human cannot send', async () => {
    const { db, service } = build();
    mixedThread(db);
    await expect(service.sendHumanMessageInput(
      { ...HUMAN, role: 'monitor' }, THREAD_ID,
      { text: 'x', idempotencyKey: randomUUID() },
    )).rejects.toMatchObject({ status: 403 });
    db.repoFor(OrganizationMember).findOne.mockResolvedValue({
      organizationId: ORG, userId: HUMAN.userId, role: 'owner', status: 'locked',
    });
    await expect(service.sendHumanMessageInput(HUMAN, THREAD_ID, {
      text: 'x', idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 403 });
  });

  it('agent replies to the human in-thread; no human queue entry', async () => {
    const { db, service } = build();
    mixedThread(db);
    const result = await service.sendMessageInput(HANAH.id, THREAD_ID, {
      text: 'reply', idempotencyKey: randomUUID(),
    });
    expect(result.expiresAt).toBeNull();
    expect(result.status).toBe('delivered');
    expect(db.repoFor(QueueEntry).save).not.toHaveBeenCalled();
    const saved = db.repoFor(Message).save.mock.calls[0][0];
    expect(saved).toMatchObject({
      senderPrincipalKind: 'agent', senderAgentId: HANAH.id,
      senderHumanUserId: null, expiresAt: null, status: 'delivered',
    });
  });

  it('agent outside the thread cannot send into it (off-thread)', async () => {
    const { db, service } = build();
    mixedThread(db);
    db.repoFor(ThreadMember).findOne.mockResolvedValue(null);
    await expect(service.sendMessageInput(PETER.id, THREAD_ID, {
      text: 'x', idempotencyKey: randomUUID(),
    })).rejects.toMatchObject({ status: 404 });
  });

  it('creates a human-agent DM with principal pair keys', async () => {
    const { db, service } = build();
    db.repoFor(Thread).findOne.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        where.dmPrincipalAKey ? null : {
          id: THREAD_ID, kind: ThreadKind.Direct, tenantId: ORG,
          createdByAgentId: null, createdByPrincipalKind: 'human',
          createdByHumanUserId: HUMAN.userId,
          createdAt: new Date(), updatedAt: new Date(),
        });
    db.repoFor(ThreadMember).find.mockResolvedValue([
      { id: 'm1', threadId: THREAD_ID, tenantId: ORG, principalKind: 'human',
        agentId: null, humanUserId: HUMAN.userId, humanDisplayName: 'Owner Sim',
        joinedAt: new Date() },
      { id: 'm2', threadId: THREAD_ID, tenantId: ORG, principalKind: 'agent',
        agentId: HANAH.id, humanUserId: null, humanDisplayName: null,
        joinedAt: new Date() },
    ]);
    const dto = await service.createHumanThread(HUMAN, {
      kind: ThreadKind.Direct, memberAgentHandles: ['muse-hanah'],
    });
    const savedThread = db.repoFor(Thread).save.mock.calls[0][0];
    expect(savedThread).toMatchObject({
      createdByPrincipalKind: 'human',
      createdByHumanUserId: HUMAN.userId,
      dmAgentAId: null,
    });
    expect(savedThread.dmPrincipalAKey).toBe(`agent:${HANAH.id}`);
    expect(savedThread.dmPrincipalBKey).toBe(`human:${HUMAN.userId}`);
    const memberRows = db.repoFor(ThreadMember).save.mock.calls[0][0];
    expect(memberRows).toHaveLength(2);
    expect(dto.hasHumanParticipant).toBe(true);
  });

  it('reopens the existing DM instead of creating a duplicate', async () => {
    const { db, service } = build();
    const members = mixedThread(db);
    db.repoFor(Thread).findOne.mockResolvedValue({
      id: THREAD_ID, kind: ThreadKind.Direct, tenantId: ORG,
      createdByAgentId: null, createdByPrincipalKind: 'human',
      createdByHumanUserId: HUMAN.userId,
      createdAt: new Date(), updatedAt: new Date(),
    });
    db.repoFor(ThreadMember).find.mockResolvedValue(members);
    const dto = await service.createHumanThread(HUMAN, {
      kind: ThreadKind.Direct, memberAgentHandles: ['muse-hanah'],
    });
    expect(dto.id).toBe(THREAD_ID);
    expect(db.dataSource.transaction).not.toHaveBeenCalled();
  });

  it('creates a group with agents and humans; rejects unknown human', async () => {
    const { db, service } = build();
    db.repoFor(Thread).findOne.mockResolvedValue({
      id: THREAD_ID, kind: ThreadKind.Group, tenantId: ORG,
      createdByAgentId: null, createdByPrincipalKind: 'human',
      createdByHumanUserId: HUMAN.userId,
      createdAt: new Date(), updatedAt: new Date(),
    });
    db.repoFor(ThreadMember).find.mockResolvedValue([
      { id: 'm1', threadId: THREAD_ID, tenantId: ORG, principalKind: 'human',
        agentId: null, humanUserId: HUMAN.userId, humanDisplayName: 'Owner Sim',
        joinedAt: new Date() },
    ]);
    const dto = await service.createHumanThread(HUMAN, {
      kind: ThreadKind.Group,
      memberAgentHandles: ['muse-hanah', 'muse-peter'],
      memberUserIds: ['user-two'],
    });
    const memberRows = db.repoFor(ThreadMember).save.mock.calls[0][0];
    expect(memberRows).toHaveLength(4);
    expect(dto.kind).toBe(ThreadKind.Group);

    const second = build();
    second.db.repoFor(OrganizationMember).find.mockResolvedValue([]);
    await expect(second.service.createHumanThread(HUMAN, {
      kind: ThreadKind.Group, memberUserIds: ['ghost'],
    })).rejects.toMatchObject({ status: 422 });
  });

  it('v0.1: only Owner creates; admin/participant/monitor create nothing', async () => {
    for (const role of ['admin', 'participant', 'monitor']) {
      for (const input of [
        { kind: ThreadKind.Direct, memberAgentHandles: ['muse-hanah'] },
        { kind: ThreadKind.Group, memberAgentHandles: ['muse-hanah', 'muse-peter'] },
      ]) {
        const { db, service } = build();
        await expect(service.createHumanThread(
          { ...HUMAN, userId: `user-${role}`, role }, input,
        )).rejects.toMatchObject({ status: 403 });
        expect(db.dataSource.transaction).not.toHaveBeenCalled();
        expect(db.repoFor(Thread).save).not.toHaveBeenCalled();
        expect(db.repoFor(ThreadMember).save).not.toHaveBeenCalled();
        expect(db.repoFor(Message).save).not.toHaveBeenCalled();
        expect(db.repoFor(QueueEntry).save).not.toHaveBeenCalled();
      }
    }
  });

  it('v0.1: stale Owner principal with demoted membership creates nothing', async () => {
    const { db, service } = build();
    db.repoFor(OrganizationMember).findOne.mockResolvedValue({
      organizationId: ORG, userId: HUMAN.userId,
      role: 'participant', status: 'active',
    });
    await expect(service.createHumanThread(HUMAN, {
      kind: ThreadKind.Direct, memberAgentHandles: ['muse-hanah'],
    })).rejects.toMatchObject({ status: 403 });
    expect(db.dataSource.transaction).not.toHaveBeenCalled();
    expect(db.repoFor(Thread).save).not.toHaveBeenCalled();
    expect(db.repoFor(ThreadMember).save).not.toHaveBeenCalled();
  });

  it('v0.1: cross-tenant and suspended agents are rejected, nothing created', async () => {
    const foreign = {
      id: '33333333-3333-4333-8333-333333333333',
      handle: 'muse-foreign', tenantId: OTHER_ORG,
    };
    const suspended = {
      id: '55555555-5555-4555-8555-555555555555',
      handle: 'muse-suspended', status: 'suspended',
    };
    for (const [agent, status] of [[foreign, 422], [suspended, 403]] as const) {
      const { db, service } = build([HANAH, agent]);
      await expect(service.createHumanThread(HUMAN, {
        kind: ThreadKind.Direct, memberAgentHandles: [agent.handle],
      })).rejects.toMatchObject({ status });
      // Group selection with the same handle is rejected too.
      await expect(service.createHumanThread(HUMAN, {
        kind: ThreadKind.Group,
        memberAgentHandles: ['muse-hanah', agent.handle],
      })).rejects.toMatchObject({ status });
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(db.repoFor(Thread).save).not.toHaveBeenCalled();
      expect(db.repoFor(ThreadMember).save).not.toHaveBeenCalled();
      expect(db.repoFor(Message).save).not.toHaveBeenCalled();
    }
  });

  it('participant member still sends inside an existing thread', async () => {
    const { db, service } = build();
    mixedThread(db);
    db.repoFor(OrganizationMember).findOne.mockResolvedValue({
      organizationId: ORG, userId: HUMAN.userId,
      role: 'participant', status: 'active',
    });
    const result = await service.sendHumanMessageInput(
      { ...HUMAN, role: 'participant' }, THREAD_ID,
      { text: 'still here', idempotencyKey: randomUUID() },
    );
    expect(result.duplicate).toBe(false);
    expect(result.status).toBe('queued');
    const entries = db.repoFor(QueueEntry).save.mock.calls[0][0];
    expect(entries).toHaveLength(1);
    expect(entries[0].recipientAgentId).toBe(HANAH.id);
  });

  it('reply must reference a message in the same thread', async () => {
    process.env.CANONICAL_WRITES_ENABLED = 'true';
    try {
      const { db, service } = build();
      mixedThread(db);
      db.repoFor(Message).findOne.mockResolvedValue(null);
      await expect(service.sendHumanMessageInput(HUMAN, THREAD_ID, {
        schemaVersion: 1,
        parts: [{ type: 'text', text: 'reply' }],
        replyToMessageId: randomUUID(),
        idempotencyKey: randomUUID(),
      })).rejects.toMatchObject({ status: 422 });
    } finally {
      delete process.env.CANONICAL_WRITES_ENABLED;
    }
  });
});
