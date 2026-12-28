/**
 * Decision cards on real PostgreSQL (simulated data only).
 *
 * The in-memory decision fake cannot enforce foreign keys or the
 * TypeORM `UPDATE ... RETURNING` result shape ([rows, count]), so
 * resolve/cancel, retention expiry + tombstone and transport-TTL
 * queue expiry are proven here against the real migrations.
 */
import './test-env';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import {
  canonicalJson,
  decisionArtifactGuaranteeUntil,
  utf8ByteLength,
  validateMessageEnvelope,
  type DecisionRequestData,
} from '@kanso-relay/shared';
import { AuditService } from '../src/audit/audit.service';
import { CryptoService } from '../src/crypto/crypto.service';
import { Agent } from '../src/database/entities/agent.entity';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import {
  DecisionCard,
  DecisionTombstone,
} from '../src/database/entities/decision-card.entity';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../src/database/entities/message.entity';
import { Organization } from '../src/database/entities/organization.entity';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../src/database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
import { ThreadMember } from '../src/database/entities/thread-member.entity';
import { DecisionsService } from '../src/decisions/decisions.service';
import { RetentionService } from '../src/retention/retention.service';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

const TENANT = '00000000-0000-4000-8000-0000000000aa';
const DAY = 24 * 3600 * 1000;

describe('Decision cards (integration, real PostgreSQL)', () => {
  let ds: DataSource;
  let crypto: CryptoService;
  let decisions: DecisionsService;
  let retention: RetentionService;
  let hanah: Agent;
  let peter: Agent;
  let ethan: Agent;
  let thread: Thread;

  const principal = (agent: Agent) => ({
    kind: 'agent' as const,
    id: agent.id,
    tenantId: TENANT,
    displayName: agent.displayName,
    handle: agent.handle,
  });

  async function makeCard(opts: {
    createdAt?: Date;
    expiresAt?: Date;
    decider?: Agent;
  } = {}): Promise<{ decisionId: string; requestMessageId: string }> {
    const createdAt = opts.createdAt ?? new Date();
    const expiresAt = opts.expiresAt ?? new Date(Date.now() + 7 * DAY);
    const request: DecisionRequestData = {
      kind: 'decision_request',
      schema_version: 1,
      decision_id: randomUUID(),
      question: 'Approve the simulated plan?',
      options: [
        { id: 'A', label: 'Yes' },
        { id: 'B', label: 'No' },
      ],
      deciders: [{ kind: 'agent', id: (opts.decider ?? peter).id }],
      expires_at: expiresAt.toISOString(),
    };
    const messageId = randomUUID();
    const envelope = validateMessageEnvelope({
      schemaVersion: 1,
      messageId,
      threadId: thread.id,
      senderAgentId: hanah.id,
      createdAt: createdAt.toISOString(),
      parts: [
        { type: 'text', text: 'Approve? 1. Yes 2. No' },
        { type: 'data', data: request },
      ],
    });
    const plaintext = canonicalJson(envelope);
    const encrypted = crypto.encrypt(plaintext);
    const guarantee = decisionArtifactGuaranteeUntil(createdAt, expiresAt);
    const messageRepo = ds.getRepository(Message);
    await messageRepo.save(messageRepo.create({
      id: messageId,
      tenantId: TENANT,
      threadId: thread.id,
      senderPrincipalKind: 'agent',
      senderAgentId: hanah.id,
      senderHumanUserId: null,
      senderDisplayName: null,
      idempotencyKey: randomUUID(),
      contentCiphertext: encrypted.ciphertext,
      contentNonce: encrypted.nonce,
      encryptionKeyId: encrypted.keyId,
      contentSizeBytes: utf8ByteLength(plaintext),
      contentFormat: MessageContentFormat.CanonicalV1,
      contentSchemaVersion: 1,
      correlationId: null,
      replyToMessageId: null,
      status: MessageStatus.Queued,
      createdAt,
      ackedAt: null,
      expiresAt: guarantee,
      expiredAt: null,
    }));
    const cardRepo = ds.getRepository(DecisionCard);
    await cardRepo.save(cardRepo.create({
      decisionId: request.decision_id,
      tenantId: TENANT,
      threadId: thread.id,
      requestMessageId: messageId,
      responseMessageId: null,
      requesterKind: 'agent',
      requesterId: hanah.id,
      status: 'pending',
      createdAt,
      expiresAt,
      terminalAt: null,
      resolvedByKind: null,
      resolvedById: null,
      artifactGuaranteeUntil: guarantee,
    }));
    return { decisionId: request.decision_id, requestMessageId: messageId };
  }

  beforeAll(async () => {
    ds = await resetTestDb();
    crypto = new CryptoService(randomBytes(32).toString('hex'));
    const audit = new AuditService(ds.getRepository(AuditLog));
    decisions = new DecisionsService(ds, crypto, audit);
    retention = new RetentionService(ds, {
      log: async () => undefined,
      purgeExpired: (now, tenantId) => audit.purgeExpired(now, tenantId),
    });
    const orgRepo = ds.getRepository(Organization);
    await orgRepo.save(orgRepo.create({
      id: TENANT, name: 'Simulated Org', slug: 'simulated-org',
    }));
    const agentRepo = ds.getRepository(Agent);
    [hanah, peter, ethan] = await agentRepo.save([
      agentRepo.create({
        tenantId: TENANT, handle: 'muse-hanah', displayName: 'Hanah',
      }),
      agentRepo.create({
        tenantId: TENANT, handle: 'muse-peter', displayName: 'Peter',
      }),
      agentRepo.create({
        tenantId: TENANT, handle: 'muse-ethan', displayName: 'Ethan',
      }),
    ]);
    const threadRepo = ds.getRepository(Thread);
    thread = await threadRepo.save(threadRepo.create({
      tenantId: TENANT,
      kind: ThreadKind.Group,
      createdByAgentId: hanah.id,
    }));
    const memberRepo = ds.getRepository(ThreadMember);
    await memberRepo.save([hanah, peter, ethan].map((agent) =>
      memberRepo.create({
        threadId: thread.id,
        principalKind: 'agent',
        agentId: agent.id,
        humanUserId: null,
        humanDisplayName: null,
        tenantId: TENANT,
      })));
  }, 60_000);

  afterAll(async () => {
    retention?.stop();
    if (ds?.isInitialized) await ds.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('resolve writes response, fanout and tombstone under real FKs', async () => {
    const { decisionId } = await makeCard();
    const result = await decisions.resolve(
      principal(peter), thread.id, decisionId,
      { option_id: 'A', idempotency_key: randomUUID() },
    );
    expect(result).toMatchObject({ status: 'resolved', duplicate: false });
    const card = await ds.getRepository(DecisionCard)
      .findOneByOrFail({ decisionId });
    expect(card.status).toBe('resolved');
    expect(card.responseMessageId).toBe(result.response_message_id);
    const response = await ds.getRepository(Message)
      .findOneByOrFail({ id: result.response_message_id });
    expect(response.replyToMessageId).toBe(card.requestMessageId);
    const fanout = await ds.getRepository(QueueEntry)
      .find({ where: { messageId: result.response_message_id } });
    expect(fanout.map((e) => e.recipientAgentId).sort())
      .toEqual([ethan.id, hanah.id].sort());
    const tombstone = await ds.getRepository(DecisionTombstone)
      .findOneByOrFail({ decisionId });
    expect(tombstone.status).toBe('resolved');
  });

  it('cancel transitions once and writes a tombstone', async () => {
    const { decisionId } = await makeCard();
    const result = await decisions.cancel(
      principal(hanah), thread.id, decisionId,
      { idempotency_key: randomUUID() },
    );
    expect(result).toMatchObject({ status: 'cancelled', duplicate: false });
    const card = await ds.getRepository(DecisionCard)
      .findOneByOrFail({ decisionId });
    expect(card.status).toBe('cancelled');
    const tombstone = await ds.getRepository(DecisionTombstone)
      .findOneByOrFail({ decisionId });
    expect(tombstone.status).toBe('cancelled');
  });

  it('retention expires overdue cards and writes tombstones', async () => {
    const { decisionId } = await makeCard({
      createdAt: new Date(Date.now() - 2 * DAY),
      expiresAt: new Date(Date.now() - DAY),
    });
    const result = await retention.runOnce(new Date(), TENANT);
    expect(result.decisionExpired).toBeGreaterThanOrEqual(1);
    const card = await ds.getRepository(DecisionCard)
      .findOneByOrFail({ decisionId });
    expect(card.status).toBe('expired');
    const tombstone = await ds.getRepository(DecisionTombstone)
      .findOneByOrFail({ decisionId });
    expect(tombstone.status).toBe('expired');
  });

  it('transport TTL expires queue entries, never decision artifacts', async () => {
    const createdAt = new Date(Date.now() - 16 * DAY);
    const { decisionId, requestMessageId } = await makeCard({
      createdAt,
      expiresAt: new Date(Date.now() + 14 * DAY),
    });
    const queueRepo = ds.getRepository(QueueEntry);
    const entries = await queueRepo.save([
      queueRepo.create({
        messageId: requestMessageId, recipientAgentId: peter.id,
        tenantId: TENANT, status: QueueEntryStatus.Pending,
      }),
      queueRepo.create({
        messageId: requestMessageId, recipientAgentId: ethan.id,
        tenantId: TENANT, status: QueueEntryStatus.Acked,
        ackedAt: new Date(Date.now() - 2 * DAY),
      }),
      queueRepo.create({
        messageId: requestMessageId, recipientAgentId: hanah.id,
        tenantId: TENANT, status: QueueEntryStatus.DeadLetter,
      }),
    ]);
    // Backdate transport age: unacked 8d, dead-letter 15d.
    await ds.query(
      `UPDATE queue_entries SET created_at = $2 WHERE id = $1`,
      [entries[0].id, new Date(Date.now() - 8 * DAY)],
    );
    await ds.query(
      `UPDATE queue_entries SET created_at = $2 WHERE id = $1`,
      [entries[2].id, new Date(Date.now() - 15 * DAY)],
    );

    const result = await retention.runOnce(new Date(), TENANT);
    expect(result.decisionQueueEntriesExpired).toBe(3);
    expect(await queueRepo.count({
      where: { messageId: requestMessageId },
    })).toBe(0);
    // Artifacts survive: card still pending, request still readable.
    const card = await ds.getRepository(DecisionCard)
      .findOneByOrFail({ decisionId });
    expect(card.status).toBe('pending');
    expect(await ds.getRepository(Message)
      .count({ where: { id: requestMessageId } })).toBe(1);
  });
});
