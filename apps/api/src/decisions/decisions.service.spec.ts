import { randomUUID } from 'node:crypto';
import {
  DecisionCard,
  DecisionIdempotency,
  DecisionTombstone,
} from '../database/entities/decision-card.entity';
import { Message } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import {
  agentPrincipal,
  buildWorld,
  DAY,
  ETHAN,
  HANAH,
  HUMAN_THREAD,
  humanPrincipal,
  LABEL_MARKER,
  MARKER,
  PETER,
  START,
  THREAD,
  THREAD2,
  type World,
} from '../testing/decision-seed';

const key = () => randomUUID();
const code = (err: unknown) => (err as { code?: string }).code;

async function expectCode(promise: Promise<unknown>, expected: string) {
  await expect(promise).rejects.toMatchObject({ code: expected });
}

describe('DecisionsService resolve/cancel', () => {
  let world: World;
  beforeEach(() => {
    world = buildWorld();
  });

  it('human decider with grant resolves once: response, fanout, audit, tombstone', async () => {
    world.grant('user-1');
    const { decisionId } = world.makeCard();
    const result = await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: key() },
    );
    expect(result).toMatchObject({
      status: 'resolved', option_id: 'A', duplicate: false,
      resolved_by: { kind: 'human', id: 'user-1' },
    });
    expect(world.cardRow(decisionId)?.status).toBe('resolved');
    expect(world.fake.rows(DecisionTombstone)).toHaveLength(1);
    const responses = world.responseMessages();
    expect(responses).toHaveLength(1);
    expect(responses[0].id).toBe(result.response_message_id);
    // Fanout to both agent members (resolver is human).
    const queue = world.fake.rows(QueueEntry)
      .filter((q) => q.messageId === result.response_message_id);
    expect(queue.map((q) => q.recipientAgentId).sort())
      .toEqual([HANAH, PETER].sort());
    // No content marker in state, idempotency or audit rows.
    const opaque = JSON.stringify([
      world.fake.rows(DecisionCard),
      world.fake.rows(DecisionIdempotency),
      world.fake.auditRows,
    ]);
    expect(opaque).not.toContain(MARKER);
    expect(opaque).not.toContain(LABEL_MARKER);
    expect(world.fake.auditRows.some((r) => r.action === 'decision.resolve'))
      .toBe(true);
  });

  it('agent decider resolves; free text beforehand does not close the card', async () => {
    const { decisionId } = world.makeCard({
      deciders: [{ kind: 'agent', id: PETER }],
    });
    await world.messaging.sendMessage(PETER, THREAD, 'A', key());
    expect(world.cardRow(decisionId)?.status).toBe('pending');
    const result = await world.decisions.resolve(
      agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
      { option_id: 'B', idempotency_key: key() },
    );
    expect(result.option_id).toBe('B');
    const queue = world.fake.rows(QueueEntry)
      .filter((q) => q.messageId === result.response_message_id);
    expect(queue.map((q) => q.recipientAgentId)).toEqual([HANAH]);
  });

  it('check order: cross-thread not_found, no-access forbidden, even when terminal', async () => {
    world.grant('user-1');
    const { decisionId } = world.makeCard();
    await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: key() },
    );
    // Wrong thread: never reveals terminal state.
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD2, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_not_found',
    );
    // No thread access: forbidden before already_resolved.
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('outsider-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
    await expectCode(
      world.decisions.resolve(
        agentPrincipal(ETHAN, 'muse-ethan'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
    // Unknown card.
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, randomUUID(),
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_not_found',
    );
  });

  it('decider without access, revoked grant, re-grant; owner-default Monitor', async () => {
    const { decisionId } = world.makeCard();
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
    const grantId = world.grant('user-1');
    world.revokeGrant(grantId);
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
    world.grant('user-1');
    await expect(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
    ).resolves.toMatchObject({ status: 'resolved' });

    // Owner on agent-agent thread (Monitor default) may resolve as decider.
    const second = world.makeCard({
      deciders: [{ kind: 'human', id: 'owner-1' }],
    });
    await expect(
      world.decisions.resolve(
        humanPrincipal('owner-1'), THREAD, second.decisionId,
        { option_id: 'B', idempotency_key: key() },
      ),
    ).resolves.toMatchObject({ status: 'resolved' });

    // Owner default does not open a human-participant thread.
    const third = world.makeCard({
      threadId: HUMAN_THREAD,
      deciders: [{ kind: 'human', id: 'owner-1' }],
    });
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('owner-1'), HUMAN_THREAD, third.decisionId,
        { option_id: 'B', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
  });

  it('non-decider member is forbidden; invalid options do not burn the key', async () => {
    const { decisionId } = world.makeCard({
      deciders: [{ kind: 'agent', id: PETER }],
    });
    await expectCode(
      world.decisions.resolve(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_forbidden',
    );
    const k = key();
    for (const bad of ['C', '', 'a', 'A ', 42, null]) {
      await expectCode(
        world.decisions.resolve(
          agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
          { option_id: bad, idempotency_key: k },
        ),
        'decision_option_invalid',
      );
    }
    expect(world.cardRow(decisionId)?.status).toBe('pending');
    expect(world.responseMessages()).toHaveLength(0);
    await expect(
      world.decisions.resolve(
        agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: k },
      ),
    ).resolves.toMatchObject({ status: 'resolved', duplicate: false });
  });

  it('idempotency: replay original, conflict on different choice, new key terminal', async () => {
    world.grant('user-1');
    const { decisionId } = world.makeCard();
    const k = key();
    const first = await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: k },
    );
    const replay = await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: k },
    );
    expect(replay).toMatchObject({
      duplicate: true,
      response_message_id: first.response_message_id,
      resolved_at: first.resolved_at,
    });
    expect(world.responseMessages()).toHaveLength(1);
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'B', idempotency_key: k },
      ),
      'decision_idempotency_conflict',
    );
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_already_resolved',
    );
    expect(world.responseMessages()).toHaveLength(1);
  });

  it('replay after expires_at inside window; after window terminal for everyone', async () => {
    world.grant('user-1');
    const { decisionId, request } = world.makeCard();
    const k = key();
    await world.decisions.resolve(
      humanPrincipal('user-1'), THREAD, decisionId,
      { option_id: 'A', idempotency_key: k },
    );
    const expires = new Date(request.expires_at).getTime();
    world.fake.clock.now = new Date(expires + DAY);
    await expect(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: k },
      ),
    ).resolves.toMatchObject({ duplicate: true });
    world.fake.clock.now = new Date(expires + 7 * DAY + 1);
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: k },
      ),
      'decision_already_resolved',
    );
    expect(world.responseMessages()).toHaveLength(1);
  });

  it('expiry boundary by database clock: before ok, at/after expired with tombstone', async () => {
    world.grant('user-1');
    const expiresAt = new Date(START.getTime() + DAY);
    const first = world.makeCard({ expires_at: expiresAt.toISOString() });
    world.fake.clock.now = new Date(expiresAt.getTime() - 1);
    await expect(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, first.decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
    ).resolves.toMatchObject({ status: 'resolved' });

    const second = world.makeCard({
      createdAt: START,
      expires_at: expiresAt.toISOString(),
    });
    world.fake.clock.now = expiresAt;
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, second.decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_expired',
    );
    expect(world.cardRow(second.decisionId)?.status).toBe('expired');
    expect(
      world.fake.rows(DecisionTombstone)
        .some((t) => t.decisionId === second.decisionId && t.status === 'expired'),
    ).toBe(true);
    expect(world.responseMessages()).toHaveLength(1);
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, second.decisionId,
        { option_id: 'B', idempotency_key: key() },
      ),
      'decision_expired',
    );
  });

  it('cancel: requester and owner only, replay, terminal codes both ways', async () => {
    const { decisionId } = world.makeCard({
      deciders: [{ kind: 'agent', id: PETER }],
    });
    await expectCode(
      world.decisions.cancel(
        agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId, {},
      ),
      'decision_forbidden',
    );
    const k = key();
    const cancelled = await world.decisions.cancel(
      agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
      { idempotency_key: k },
    );
    expect(cancelled).toMatchObject({ status: 'cancelled', duplicate: false });
    await expect(
      world.decisions.cancel(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
        { idempotency_key: k },
      ),
    ).resolves.toMatchObject({ duplicate: true });
    await expectCode(
      world.decisions.cancel(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
        { idempotency_key: key() },
      ),
      'decision_cancelled',
    );
    await expectCode(
      world.decisions.resolve(
        agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      'decision_cancelled',
    );

    // Owner without thread access may cancel; revoked requester may not.
    const second = world.makeCard();
    await expect(
      world.decisions.cancel(
        humanPrincipal('owner-1'), THREAD, second.decisionId, {},
      ),
    ).resolves.toMatchObject({ status: 'cancelled' });
    const third = world.makeCard();
    world.removeMember(THREAD, HANAH);
    await expectCode(
      world.decisions.cancel(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, third.decisionId, {},
      ),
      'decision_forbidden',
    );
  });

  it('concurrent resolves and resolve-vs-cancel decide exactly once', async () => {
    const { decisionId } = world.makeCard({
      deciders: [
        { kind: 'agent', id: PETER },
        { kind: 'agent', id: HANAH },
      ],
    });
    const results = await Promise.allSettled([
      world.decisions.resolve(
        agentPrincipal(PETER, 'muse-peter'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      world.decisions.resolve(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
        { option_id: 'B', idempotency_key: key() },
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected');
    expect(code((loser as PromiseRejectedResult).reason))
      .toBe('decision_already_resolved');
    expect(world.responseMessages()).toHaveLength(1);

    const second = world.makeCard({
      deciders: [{ kind: 'agent', id: PETER }],
    });
    const race = await Promise.allSettled([
      world.decisions.resolve(
        agentPrincipal(PETER, 'muse-peter'), THREAD, second.decisionId,
        { option_id: 'A', idempotency_key: key() },
      ),
      world.decisions.cancel(
        agentPrincipal(HANAH, 'muse-hanah'), THREAD, second.decisionId, {},
      ),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(['resolved', 'cancelled'])
      .toContain(world.cardRow(second.decisionId)?.status);
    expect(world.fake.rows(DecisionTombstone)).toHaveLength(2);
  });

  it.each(['claim', 'message', 'queue', 'idempotency', 'tombstone', 'audit'])(
    'failure injection at %s rolls back resolve; same key then succeeds once',
    async (step) => {
      world.grant('user-1');
      const { decisionId } = world.makeCard();
      const k = key();
      world.fake.failOnce.add(step);
      await expect(
        world.decisions.resolve(
          humanPrincipal('user-1'), THREAD, decisionId,
          { option_id: 'A', idempotency_key: k },
        ),
      ).rejects.toThrow(`injected failure: ${step}`);
      expect(world.cardRow(decisionId)?.status).toBe('pending');
      expect(world.responseMessages()).toHaveLength(0);
      expect(world.fake.rows(QueueEntry)).toHaveLength(0);
      expect(world.fake.rows(DecisionIdempotency)).toHaveLength(0);
      expect(world.fake.rows(DecisionTombstone)).toHaveLength(0);
      expect(
        world.fake.auditRows.some((r) => r.action === 'decision.resolve'),
      ).toBe(false);
      await expect(
        world.decisions.resolve(
          humanPrincipal('user-1'), THREAD, decisionId,
          { option_id: 'A', idempotency_key: k },
        ),
      ).resolves.toMatchObject({ status: 'resolved', duplicate: false });
      expect(world.responseMessages()).toHaveLength(1);
    },
  );

  it.each(['claim', 'idempotency', 'tombstone', 'audit'])(
    'failure injection at %s rolls back cancel',
    async (step) => {
      const { decisionId } = world.makeCard();
      const k = key();
      world.fake.failOnce.add(step);
      await expect(
        world.decisions.cancel(
          agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
          { idempotency_key: k },
        ),
      ).rejects.toThrow(`injected failure: ${step}`);
      expect(world.cardRow(decisionId)?.status).toBe('pending');
      expect(world.fake.rows(DecisionTombstone)).toHaveLength(0);
      await expect(
        world.decisions.cancel(
          agentPrincipal(HANAH, 'muse-hanah'), THREAD, decisionId,
          { idempotency_key: k },
        ),
      ).resolves.toMatchObject({ status: 'cancelled', duplicate: false });
    },
  );

  it('missing idempotency key and unknown fields are validation failures', async () => {
    world.grant('user-1');
    const { decisionId } = world.makeCard();
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId, { option_id: 'A' },
      ),
      'decision_validation_failed',
    );
    await expectCode(
      world.decisions.resolve(
        humanPrincipal('user-1'), THREAD, decisionId,
        { option_id: 'A', idempotency_key: key(), extra: 1 },
      ),
      'decision_validation_failed',
    );
    expect(world.fake.rows(Message)).toHaveLength(1);
  });
});
