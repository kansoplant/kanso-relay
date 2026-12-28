/**
 * Simulated world for decision-card tests: one tenant, agent and
 * human principals, an agent–agent thread and a human thread.
 * All data is fabricated; marker strings prove content never leaks
 * into state/audit rows.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  canonicalJson,
  decisionArtifactGuaranteeUntil,
  utf8ByteLength,
  validateMessageEnvelope,
  type DecisionRequestData,
} from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Agent } from '../database/entities/agent.entity';
import {
  DecisionCard,
  DecisionIdempotency,
  DecisionTombstone,
} from '../database/entities/decision-card.entity';
import { HumanThreadGrant } from '../database/entities/human-thread-grant.entity';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../database/entities/message.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { DecisionsService } from '../decisions/decisions.service';
import { MessagingService } from '../messaging/messaging.service';
import { createDecisionFake, type DecisionFake } from './decision-fake';

export const TENANT = '00000000-0000-4000-8000-000000000001';
export const OTHER_TENANT = '00000000-0000-4000-8000-000000000002';
export const HANAH = '11111111-1111-4111-8111-111111111111';
export const PETER = '22222222-2222-4222-8222-222222222222';
export const ETHAN = '33333333-3333-4333-8333-333333333333';
export const THREAD = '44444444-4444-4444-8444-444444444444';
export const THREAD2 = '55555555-5555-4555-8555-555555555555';
export const HUMAN_THREAD = '66666666-6666-4666-8666-666666666666';
export const START = new Date('2026-12-28T00:00:00.000Z');
export const DAY = 24 * 3600 * 1000;
export const MARKER = 'MARKER-QUESTION-7f3a';
export const LABEL_MARKER = 'MARKER-LABEL-9b1c';

export const agentPrincipal = (id: string, handle: string) => ({
  kind: 'agent' as const,
  id,
  tenantId: TENANT,
  displayName: handle,
  handle,
});
export const humanPrincipal = (id: string) => ({
  kind: 'human' as const,
  id,
  tenantId: TENANT,
  displayName: id,
});

export interface World {
  fake: DecisionFake;
  crypto: CryptoService;
  decisions: DecisionsService;
  messaging: MessagingService;
  makeCard: (overrides?: Partial<DecisionRequestData> & {
    threadId?: string;
    requesterKind?: 'human' | 'agent';
    requesterId?: string;
    createdAt?: Date;
  }) => { decisionId: string; requestMessageId: string; request: DecisionRequestData };
  grant: (userId: string, threadId?: string) => string;
  revokeGrant: (grantId: string) => void;
  removeMember: (threadId: string, agentId?: string, userId?: string) => void;
  cardRow: (decisionId: string) => Record<string, unknown> | undefined;
  responseMessages: () => Record<string, unknown>[];
}

export function buildWorld(): World {
  process.env.CANONICAL_WRITES_ENABLED = 'true';
  const fake = createDecisionFake(
    {
      DecisionCard, DecisionTombstone, DecisionIdempotency,
      Message, QueueEntry,
    },
    new Date(START),
  );
  const crypto = new CryptoService(randomBytes(32).toString('hex'));
  const agents = [
    { id: HANAH, handle: 'muse-hanah', displayName: 'Hanah', tenantId: TENANT, status: 'active' },
    { id: PETER, handle: 'muse-peter', displayName: 'Peter', tenantId: TENANT, status: 'active' },
    { id: ETHAN, handle: 'muse-ethan', displayName: 'Ethan', tenantId: TENANT, status: 'active' },
  ];
  for (const agent of agents) fake.insert(Agent, agent);
  for (const [userId, role] of [
    ['owner-1', 'owner'],
    ['user-1', 'participant'],
    ['monitor-1', 'monitor'],
    ['outsider-1', 'participant'],
  ] as const) {
    fake.insert(OrganizationMember, {
      id: randomUUID(), organizationId: TENANT, userId, role, status: 'active',
    });
  }
  const threads = [
    { id: THREAD, tenantId: TENANT, kind: ThreadKind.Direct },
    { id: THREAD2, tenantId: TENANT, kind: ThreadKind.Group },
    { id: HUMAN_THREAD, tenantId: TENANT, kind: ThreadKind.Group },
  ];
  for (const thread of threads) fake.insert(Thread, thread);
  const member = (threadId: string, agentId?: string, userId?: string) =>
    fake.insert(ThreadMember, {
      id: randomUUID(),
      threadId,
      principalKind: userId ? 'human' : 'agent',
      agentId: agentId ?? null,
      humanUserId: userId ?? null,
      humanDisplayName: userId ?? null,
      tenantId: TENANT,
      joinedAt: START,
    });
  member(THREAD, HANAH);
  member(THREAD, PETER);
  member(THREAD2, HANAH);
  member(THREAD2, PETER);
  member(THREAD2, ETHAN);
  member(HUMAN_THREAD, HANAH);
  member(HUMAN_THREAD, undefined, 'user-1');

  const agentResolver = {
    findByHandle: async (handle: string) =>
      agents.find((a) => a.handle === handle) ?? null,
    findById: async (id: string) => agents.find((a) => a.id === id) ?? null,
    findByIds: async (ids: string[]) =>
      new Map(agents.filter((a) => ids.includes(a.id)).map((a) => [a.id, a])),
  };
  const messaging = new MessagingService(
    fake.dataSource,
    crypto,
    { canMessage: async () => true } as never,
    agentResolver as never,
    fake.audit as never,
  );
  const decisions = new DecisionsService(
    fake.dataSource,
    crypto,
    fake.audit as never,
  );

  const makeCard: World['makeCard'] = (overrides = {}) => {
    const createdAt = overrides.createdAt ?? new Date(fake.clock.now);
    const threadId = overrides.threadId ?? THREAD;
    const {
      requesterKind: requesterKindOverride,
      requesterId: requesterIdOverride,
      ...restOverrides
    } = overrides;
    const requestOverrides = { ...restOverrides } as Record<string, unknown>;
    delete requestOverrides.threadId;
    delete requestOverrides.createdAt;
    const request: DecisionRequestData = {
      kind: 'decision_request',
      schema_version: 1,
      decision_id: randomUUID(),
      question: `${MARKER} approve?`,
      options: [
        { id: 'A', label: `${LABEL_MARKER} yes` },
        { id: 'B', label: 'No' },
      ],
      deciders: [{ kind: 'human', id: 'user-1' }],
      expires_at: new Date(createdAt.getTime() + 7 * DAY).toISOString(),
      ...requestOverrides,
    };
    const requesterKind = requesterKindOverride ?? 'agent';
    const requesterId = requesterIdOverride ?? HANAH;
    const messageId = randomUUID();
    const envelope = validateMessageEnvelope({
      schemaVersion: 1,
      messageId,
      threadId,
      senderAgentId: requesterKind === 'agent' ? requesterId : null,
      ...(requesterKind === 'human'
        ? { senderPrincipalKind: 'human' as const, senderHumanUserId: requesterId }
        : {}),
      createdAt: createdAt.toISOString(),
      parts: [
        { type: 'text', text: `${request.question} 1. A 2. B` },
        { type: 'data', data: request },
      ],
    });
    const plaintext = canonicalJson(envelope);
    const encrypted = crypto.encrypt(plaintext);
    const guarantee = decisionArtifactGuaranteeUntil(
      createdAt,
      new Date(request.expires_at),
    );
    fake.insert(Message, {
      id: messageId,
      tenantId: TENANT,
      threadId,
      senderPrincipalKind: requesterKind,
      senderAgentId: requesterKind === 'agent' ? requesterId : null,
      senderHumanUserId: requesterKind === 'human' ? requesterId : null,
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
    });
    fake.insert(DecisionCard, {
      decisionId: request.decision_id,
      tenantId: TENANT,
      threadId,
      requestMessageId: messageId,
      responseMessageId: null,
      requesterKind,
      requesterId,
      status: 'pending',
      createdAt,
      expiresAt: new Date(request.expires_at),
      terminalAt: null,
      resolvedByKind: null,
      resolvedById: null,
      artifactGuaranteeUntil: guarantee,
    });
    return { decisionId: request.decision_id, requestMessageId: messageId, request };
  };

  return {
    fake,
    crypto,
    decisions,
    messaging,
    makeCard,
    grant: (userId, threadId = THREAD) => {
      const id = randomUUID();
      fake.insert(HumanThreadGrant, {
        id, organizationId: TENANT, userId, threadId,
        grantedByUserId: 'owner-1', expiresAt: null, reason: 'test',
        revokedAt: null, revokedByUserId: null, createdAt: START,
      });
      return id;
    },
    revokeGrant: (grantId) => {
      const table = fake.tables.get(HumanThreadGrant)!;
      const row = table.get(grantId)!;
      row.revokedAt = new Date(fake.clock.now);
    },
    removeMember: (threadId, agentId, userId) => {
      const table = fake.tables.get(ThreadMember)!;
      for (const [pk, row] of [...table]) {
        if (
          row.threadId === threadId &&
          (agentId ? row.agentId === agentId : row.humanUserId === userId)
        ) {
          table.delete(pk);
        }
      }
    },
    cardRow: (decisionId) =>
      fake.rows(DecisionCard).find((r) => r.decisionId === decisionId),
    responseMessages: () =>
      fake.rows(Message).filter((r) => r.replyToMessageId != null),
  };
}
