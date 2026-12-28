import { randomUUID } from 'node:crypto';
import {
  DecisionCard,
  DecisionIdempotency,
  DecisionTombstone,
} from '../database/entities/decision-card.entity';
import { Message } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { DecisionCards20261228150000 } from '../database/migrations/20261228150000-DecisionCards';
import { McpService } from '../mcp/mcp.service';
import { RetentionService } from '../retention/retention.service';
import {
  agentPrincipal,
  buildWorld,
  DAY,
  HANAH,
  HUMAN_THREAD,
  humanPrincipal,
  LABEL_MARKER,
  MARKER,
  OTHER_TENANT,
  PETER,
  START,
  TENANT,
  THREAD,
  type World,
} from '../testing/decision-seed';
import { DecisionProjection } from './decision-projection';

const key = () => randomUUID();

function requestData(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'decision_request',
    schema_version: 1,
    decision_id: randomUUID(),
    question: `${MARKER} approve?`,
    options: [
      { id: 'A', label: `${LABEL_MARKER} yes` },
      { id: 'B', label: 'No' },
    ],
    deciders: [{ kind: 'agent', id: PETER }],
    expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
    ...overrides,
  };
}

function cardInput(data: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    parts: [
      { type: 'text', text: 'Approve? A. Yes B. No' },
      { type: 'data', data },
    ],
    idempotencyKey: key(),
  } as never;
}

function responseData(decisionId = randomUUID()) {
  return {
    kind: 'decision_response',
    schema_version: 1,
    decision_id: decisionId,
    option_id: 'A',
    resolved_by: { kind: 'agent', id: PETER },
    resolved_at: new Date().toISOString(),
  };
}

function mcp(world: World): McpService {
  return new McpService(
    world.messaging,
    {} as never,
    {} as never,
    world.decisions,
  );
}

function mcpAgent(id = HANAH, handle = 'muse-hanah') {
  return {
    agentId: id,
    handle,
    displayName: handle,
    title: null,
    scope: 'messaging',
    status: 'active',
    tokenId: randomUUID(),
    tenantId: TENANT,
  } as never;
}

function toolJson(result: { content: unknown }): Record<string, unknown> {
  const content = result.content as { text: string }[];
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

describe('decision send gate, MCP parity, projection, retention, migration', () => {
  let world: World;
  beforeEach(() => {
    world = buildWorld();
  });

  it('agent send registers opaque state atomically with guarantee expiry and fanout', async () => {
    const data = requestData();
    const sent = await world.messaging.sendMessageInput(
      HANAH,
      THREAD,
      cardInput(data),
    );
    expect(sent.duplicate).toBe(false);
    const card = world.cardRow(data.decision_id as string);
    expect(card).toMatchObject({
      status: 'pending',
      threadId: THREAD,
      requestMessageId: sent.messageId,
      requesterKind: 'agent',
      requesterId: HANAH,
    });
    const message = world.fake.rows(Message)
      .find((row) => row.id === sent.messageId)!;
    const created = message.createdAt as Date;
    expect((message.expiresAt as Date).getTime() - created.getTime())
      .toBe(90 * DAY);
    expect(card?.artifactGuaranteeUntil).toEqual(message.expiresAt);
    expect(
      world.fake.rows(QueueEntry)
        .filter((row) => row.messageId === sent.messageId)
        .map((row) => row.recipientAgentId),
    ).toEqual([PETER]);
    const opaque = JSON.stringify([
      world.fake.rows(DecisionCard),
      world.fake.auditRows,
    ]);
    expect(opaque).not.toContain(MARKER);
    expect(opaque).not.toContain(LABEL_MARKER);
  });

  it('human send registers the human requester in a human thread', async () => {
    const data = requestData({
      deciders: [{ kind: 'human', id: 'user-1' }],
    });
    const sent = await world.messaging.sendHumanMessageInput(
      {
        userId: 'user-1',
        organizationId: TENANT,
        displayName: 'User One',
        role: 'participant',
      },
      HUMAN_THREAD,
      cardInput(data),
    );
    expect(world.cardRow(data.decision_id as string)).toMatchObject({
      requestMessageId: sent.messageId,
      requesterKind: 'human',
      requesterId: 'user-1',
    });
  });

  it('duplicate and tombstoned decision ids and unknown deciders are rejected', async () => {
    const data = requestData();
    await world.messaging.sendMessageInput(HANAH, THREAD, cardInput(data));
    await expect(
      world.messaging.sendMessageInput(HANAH, THREAD, cardInput(data)),
    ).rejects.toMatchObject({ code: 'decision_validation_failed' });

    const tombstoned = requestData();
    world.fake.insert(DecisionTombstone, {
      decisionId: tombstoned.decision_id,
      threadId: THREAD,
      status: 'cancelled',
      createdAt: START,
      expiresAt: new Date(START.getTime() + DAY),
      terminalAt: START,
    });
    await expect(
      world.messaging.sendMessageInput(
        HANAH, THREAD, cardInput(tombstoned),
      ),
    ).rejects.toMatchObject({ code: 'decision_validation_failed' });

    for (const deciders of [
      [{ kind: 'agent', id: randomUUID() }],
      [{ kind: 'human', id: 'missing-user' }],
    ]) {
      await expect(
        world.messaging.sendMessageInput(
          HANAH, THREAD, cardInput(requestData({ deciders })),
        ),
      ).rejects.toMatchObject({ code: 'decision_validation_failed' });
    }
    expect(world.fake.rows(DecisionCard)).toHaveLength(1);
    expect(world.fake.rows(Message)).toHaveLength(1);
  });

  it('client decision_response is forbidden on agent, human and MCP sends', async () => {
    await expect(
      world.messaging.sendMessageInput(
        HANAH, THREAD, cardInput(responseData()),
      ),
    ).rejects.toMatchObject({ code: 'decision_response_forbidden' });
    await expect(
      world.messaging.sendHumanMessageInput(
        {
          userId: 'user-1',
          organizationId: TENANT,
          displayName: 'User One',
          role: 'participant',
        },
        HUMAN_THREAD,
        cardInput(responseData()),
      ),
    ).rejects.toMatchObject({ code: 'decision_response_forbidden' });

    const result = await mcp(world).dispatch(mcpAgent(), 'send_message', {
      to: `thread:${THREAD}`,
      schemaVersion: 1,
      parts: [
        { type: 'text', text: 'Selected: Yes' },
        { type: 'data', data: responseData() },
      ],
      idempotencyKey: key(),
    });
    expect(result.isError).toBe(true);
    expect(toolJson(result).code).toBe('decision_response_forbidden');
    expect(world.fake.rows(Message)).toHaveLength(0);
    expect(world.fake.rows(DecisionCard)).toHaveLength(0);
  });

  it('send failure after message insert rolls back message, state and fanout', async () => {
    world.fake.failOnce.add('queue');
    const data = requestData();
    await expect(
      world.messaging.sendMessageInput(HANAH, THREAD, cardInput(data)),
    ).rejects.toThrow('injected failure: queue');
    expect(world.fake.rows(Message)).toHaveLength(0);
    expect(world.fake.rows(DecisionCard)).toHaveLength(0);
    expect(world.fake.rows(QueueEntry)).toHaveLength(0);
  });

  it('MCP send_message and resolve_decision share REST semantics and error codes', async () => {
    const data = requestData();
    const sent = await mcp(world).dispatch(mcpAgent(), 'send_message', {
      to: `thread:${THREAD}`,
      schemaVersion: 1,
      parts: [
        { type: 'text', text: 'Approve? A. Yes B. No' },
        { type: 'data', data },
      ],
      idempotencyKey: key(),
    });
    expect(sent.isError).toBeUndefined();
    expect(world.cardRow(data.decision_id as string)?.status).toBe('pending');

    const resolved = await mcp(world).dispatch(
      mcpAgent(PETER, 'muse-peter'),
      'resolve_decision',
      {
        threadId: THREAD,
        decisionId: data.decision_id,
        optionId: 'A',
        idempotencyKey: 'mcp-resolve-key',
      },
    );
    expect(resolved.isError).toBeUndefined();
    expect(toolJson(resolved)).toMatchObject({
      status: 'resolved',
      option_id: 'A',
      duplicate: false,
    });

    const again = await mcp(world).dispatch(
      mcpAgent(PETER, 'muse-peter'),
      'resolve_decision',
      {
        threadId: THREAD,
        decisionId: data.decision_id,
        optionId: 'B',
        idempotencyKey: 'another-key',
      },
    );
    expect(again.isError).toBe(true);
    expect(toolJson(again).code).toBe('decision_already_resolved');
  });

  it('projection computes can_resolve per viewer and resolved fields from response', async () => {
    const { decisionId, requestMessageId } = world.makeCard({
      deciders: [{ kind: 'agent', id: PETER }],
    });
    const projection = new DecisionProjection(
      world.fake.dataSource,
      world.crypto,
    );
    const messages = world.fake.rows(Message) as never[];
    const asPeter = await projection.forMessages(
      messages, agentPrincipal(PETER, 'muse-peter'),
    );
    expect(asPeter.get(requestMessageId)).toMatchObject({
      decision_id: decisionId,
      status: 'pending',
      can_resolve: true,
    });
    const asHanah = await projection.forMessages(
      messages, agentPrincipal(HANAH, 'muse-hanah'),
    );
    expect(asHanah.get(requestMessageId)?.can_resolve).toBe(false);
    const anonymous = await projection.forMessages(messages, null);
    expect(anonymous.get(requestMessageId)?.can_resolve).toBe(false);

    await world.decisions.resolve(
      agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
      { option_id: 'B', idempotency_key: key() },
    );
    const resolved = await projection.forMessages(
      world.fake.rows(Message) as never[],
      agentPrincipal(PETER, 'muse-peter'),
    );
    expect(resolved.get(requestMessageId)).toMatchObject({
      status: 'resolved',
      can_resolve: false,
      selected_option_id: 'B',
      resolved_by: { kind: 'agent', id: PETER },
    });
    expect(resolved.get(requestMessageId)?.resolved_at).toBeTruthy();

    const listed = await world.messaging.listMessages(PETER, THREAD, {});
    expect(
      listed.data.find((row) => row.id === requestMessageId)?.decision,
    ).toMatchObject({ status: 'resolved', selected_option_id: 'B' });
    const admin = await world.messaging.listMessagesAsAdmin(THREAD, {
      tenantId: TENANT,
    });
    expect(
      admin.data.find((row) => row.id === requestMessageId)?.decision,
    ).toBeUndefined();
  });

  it('retention expires overdue cards, protects artifacts, then purges past guarantee', async () => {
    const retention = new RetentionService(
      world.fake.dataSource,
      world.fake.audit as never,
    );
    const { decisionId, requestMessageId } = world.makeCard({
      deciders: [{ kind: 'human', id: 'user-1' }],
      expires_at: new Date(START.getTime() + 30 * DAY).toISOString(),
    });
    world.grant('user-1');

    // Transport TTL horizon passes while the card is still pending:
    // generic retention must not mark or delete the artifact.
    let result = await retention.runOnce(
      new Date(START.getTime() + 8 * DAY), TENANT,
    );
    expect(result.decisionExpired).toBe(0);
    expect(world.fake.rows(Message)).toHaveLength(1);
    expect(world.cardRow(decisionId)?.status).toBe('pending');

    // Resolve late in the card life; replay still works after expiry
    // inside the seven-day retry window.
    world.fake.clock.now = new Date(START.getTime() + 29 * DAY);
    const resolveKey = key();
    await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: resolveKey },
    );
    world.fake.clock.now = new Date(START.getTime() + 36 * DAY);
    await expect(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: resolveKey },
      ),
    ).resolves.toMatchObject({ duplicate: true });

    // Before the 90-day guarantee, retention deletes no artifact.
    result = await retention.runOnce(
      new Date(START.getTime() + 89 * DAY), TENANT,
    );
    expect(result.decisionArtifactsPurged).toBe(0);
    expect(world.fake.rows(Message)).toHaveLength(2);
    expect(world.fake.rows(DecisionIdempotency)).toHaveLength(1);

    // Another tenant scope cannot purge this tenant's artifacts.
    result = await retention.runOnce(
      new Date(START.getTime() + 91 * DAY), OTHER_TENANT,
    );
    expect(result.decisionArtifactsPurged).toBe(0);
    expect(world.fake.rows(Message)).toHaveLength(2);

    // Past guarantee: state, idempotency and messages go; tombstone stays.
    result = await retention.runOnce(
      new Date(START.getTime() + 91 * DAY), TENANT,
    );
    expect(result.decisionArtifactsPurged).toBe(1);
    expect(world.fake.rows(Message)).toHaveLength(0);
    expect(world.fake.rows(DecisionCard)).toHaveLength(0);
    expect(world.fake.rows(DecisionIdempotency)).toHaveLength(0);
    expect(world.fake.rows(DecisionTombstone)).toEqual([
      expect.objectContaining({
        decisionId,
        threadId: THREAD,
        status: 'resolved',
      }),
    ]);
    expect(requestMessageId).toBeTruthy();
    world.fake.clock.now = new Date(START.getTime() + 91 * DAY);
    await expect(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: resolveKey },
      ),
    ).rejects.toMatchObject({ code: 'decision_already_resolved' });
  });

  it('retention transitions overdue pending cards to expired with tombstone', async () => {
    const retention = new RetentionService(
      world.fake.dataSource,
      world.fake.audit as never,
    );
    const { decisionId } = world.makeCard({
      expires_at: new Date(START.getTime() + DAY).toISOString(),
    });
    const result = await retention.runOnce(
      new Date(START.getTime() + 2 * DAY), TENANT,
    );
    expect(result.decisionExpired).toBe(1);
    expect(world.cardRow(decisionId)).toMatchObject({
      status: 'expired',
      terminalAt: new Date(START.getTime() + DAY),
    });
    expect(world.fake.rows(DecisionTombstone)).toEqual([
      expect.objectContaining({ decisionId, status: 'expired' }),
    ]);
    expect(world.fake.rows(Message)).toHaveLength(1);
  });

  it('migration creates opaque tables, RESTRICT artifact FKs and guarded rollback', async () => {
    const migration = new DecisionCards20261228150000();
    const upSql: string[] = [];
    await migration.up({
      query: jest.fn(async (sql: string) => {
        upSql.push(sql);
      }),
    } as never);
    const joined = upSql.join('\n');
    expect(joined).toContain('CREATE TABLE "decision_cards"');
    expect(joined).toContain('CREATE TABLE "decision_tombstones"');
    expect(joined).toContain('CREATE TABLE "decision_idempotency"');
    expect(joined).not.toMatch(/"question"|"context"|"label"|"deciders"/);
    expect(joined).toContain('"option_id_hash"');
    expect(joined).not.toMatch(/"option_id"\s/);
    expect(joined.match(/ON DELETE RESTRICT/g)).toHaveLength(3);
    expect(joined).toContain('UQ_decision_idempotency_principal_key');

    const downSql: string[] = [];
    await migration.down({
      query: jest.fn(async (sql: string) => {
        downSql.push(sql);
      }),
    } as never);
    expect(downSql[0]).toContain('DecisionCards down refused');
    expect(downSql.join('\n')).toContain('DROP TABLE IF EXISTS "decision_cards"');
  });
});
