import 'reflect-metadata';
import {
  MailboxFenceOps,
  assertEnqueueAllowed,
  assertMailboxNotFenced,
} from './mailbox-fence';
import { MailboxFenceController } from './mailbox-fence.controller';

/**
 * ADR-0044 mailbox fence: stateful fake interpreting only the
 * statements mailbox-fence.ts issues (advisory lock, one-statement
 * snapshot, upsert, release, gate select, seal). Counts are
 * all-sender by construction here — the snapshot SQL has no sender
 * filter, which one test asserts directly. Simulated data only.
 */
const TENANT = '00000000-0000-4000-8000-000000000001';
const RECIPIENT = '11111111-1111-4111-8111-111111111111';
const SENDER = '22222222-2222-4222-8222-222222222222';
const FOREIGN = '33333333-3333-4333-8333-333333333333';
const MESSAGE = '44444444-4444-4444-8444-444444444444';
const KEY = 'trial-key-1';

interface Row {
  recipient_agent_id: string;
  epoch: number;
  state: string;
  allowed_sender_agent_id: string;
  allowed_idempotency_key: string;
  consumed_message_id: string | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

function buildFake() {
  const state = {
    now: new Date('2026-12-30T12:00:00.000Z'),
    counts: { pending: 0, claimed: 0, deadLetter: 0 },
    fence: null as Row | null,
    locks: [] as string[],
    statements: [] as string[],
  };
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    state.statements.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) {
      state.locks.push(String(params[0]));
      return [];
    }
    if (sql.includes('row_to_json')) {
      return [{
        pending: String(state.counts.pending),
        claimed: String(state.counts.claimed),
        deadLetter: String(state.counts.deadLetter),
        snapshotAt: state.now,
        fence: state.fence ? { ...state.fence } : null,
      }];
    }
    if (sql.includes('INSERT INTO mailbox_fences')) {
      const [tenant, recipient, sender, key, ttl] = params as string[];
      void tenant;
      state.fence = {
        recipient_agent_id: recipient,
        epoch: (state.fence?.epoch ?? 0) + 1,
        state: 'open',
        allowed_sender_agent_id: sender,
        allowed_idempotency_key: key,
        consumed_message_id: null,
        expires_at: new Date(state.now.getTime() + Number(ttl) * 1000),
        created_at: state.now,
        updated_at: state.now,
      };
      return [];
    }
    if (sql.includes("SET state = 'released'")) {
      if (state.fence) state.fence.state = 'released';
      return [];
    }
    if (sql.includes("SET state = 'sealed'")) {
      if (!state.fence || state.fence.state !== 'open') return [];
      state.fence.state = 'sealed';
      state.fence.consumed_message_id = String(params[2]);
      // TypeORM UPDATE ... RETURNING yields [rows, count].
      return [[{ recipient_agent_id: RECIPIENT }], 1];
    }
    if (sql.includes('"notExpired"')) {
      if (!state.fence) return [];
      return [{
        ...state.fence,
        notExpired: state.fence.expires_at.getTime() > state.now.getTime(),
      }];
    }
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const manager = { query };
  const dataSource = {
    query,
    transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
  };
  const ops = new MailboxFenceOps(dataSource as never);
  const gate = (over: Record<string, unknown> = {}) =>
    assertEnqueueAllowed(manager as never, {
      tenantId: TENANT,
      recipientAgentIds: [RECIPIENT],
      senderAgentId: SENDER,
      idempotencyKey: KEY,
      messageId: MESSAGE,
      ...over,
    } as never);
  const acquire = (over: Record<string, unknown> = {}) =>
    ops.acquire(RECIPIENT, TENANT, {
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      ttlSeconds: 600,
      ...over,
    } as never);
  return { state, ops, gate, acquire, query, manager };
}

describe('MailboxFenceOps.acquire', () => {
  it('acquires on an empty mailbox and reports all-sender counts', async () => {
    const { state, acquire } = buildFake();
    state.counts.deadLetter = 2; // never claimed: reported, not blocking
    const res = await acquire();
    expect(res.version).toBe(1);
    expect(res.counts).toEqual({ pending: 0, claimed: 0, deadLetter: 2 });
    expect(res.fence).toMatchObject({
      recipientAgentId: RECIPIENT,
      epoch: 1,
      state: 'open',
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      consumedMessageId: null,
      expired: false,
    });
    expect(res.fence?.expiresAt).toBe('2026-12-30T12:10:00.000Z');
    expect(state.locks).toEqual([`mailbox-fence:${RECIPIENT}`]);
    // Snapshot counts have no sender filter (all senders counted).
    const snap = state.statements.find((s) => s.includes('row_to_json'))!;
    expect(snap).not.toContain('sender_agent_id =');
    expect(snap).toContain('recipient_agent_id = $1');
    expect(snap).toContain('tenant_id = $2');
  });

  it('rejects acquire when a foreign sender has pending mail', async () => {
    const { state, acquire } = buildFake();
    state.counts.pending = 1;
    await expect(acquire()).rejects.toMatchObject({
      code: 'mailbox_not_empty',
      status: 409,
      response: { error: { details: { counts: { pending: 1 } } } },
    });
    expect(state.fence).toBeNull();
  });

  it('rejects acquire when mail is claimed', async () => {
    const { state, acquire } = buildFake();
    state.counts.claimed = 1;
    await expect(acquire()).rejects.toMatchObject({
      code: 'mailbox_not_empty',
      status: 409,
    });
  });

  it('rejects a second acquire while a fence is active', async () => {
    const { acquire } = buildFake();
    await acquire();
    await expect(acquire()).rejects.toMatchObject({
      code: 'mailbox_fence_active',
      status: 409,
    });
  });

  it('expired fence stays blocking until explicit release (R2 fail-closed)', async () => {
    const { state, acquire, ops } = buildFake();
    await acquire();
    state.now = new Date(state.now.getTime() + 601_000);
    await expect(acquire({ allowedIdempotencyKey: 'trial-key-2' }))
      .rejects.toMatchObject({ code: 'mailbox_fence_active', status: 409 });
    await ops.release(RECIPIENT, TENANT, 1);
    const res = await acquire({ allowedIdempotencyKey: 'trial-key-2' });
    expect(res.fence).toMatchObject({
      epoch: 2,
      state: 'open',
      allowedIdempotencyKey: 'trial-key-2',
      expired: false,
    });
  });

  it('validates sender, key length and ttl bounds', async () => {
    const { acquire } = buildFake();
    for (const over of [
      { allowedSenderAgentId: 'nope' },
      { allowedIdempotencyKey: '' },
      { allowedIdempotencyKey: 'x'.repeat(129) },
      { ttlSeconds: 59 },
      { ttlSeconds: 3601 },
      { ttlSeconds: 60.5 },
    ]) {
      await expect(acquire(over)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    }
  });
});

describe('assertEnqueueAllowed', () => {
  it('allows enqueue with no fence', async () => {
    const { gate } = buildFake();
    await expect(gate()).resolves.toBeUndefined();
  });

  it('blocks a foreign sender and the allowed sender with a wrong key', async () => {
    const { acquire, gate } = buildFake();
    await acquire();
    await expect(gate({ senderAgentId: FOREIGN })).rejects.toMatchObject({
      code: 'mailbox_fenced',
      status: 409,
    });
    await expect(gate({ idempotencyKey: 'other' })).rejects.toMatchObject({
      code: 'mailbox_fenced',
    });
  });

  it('blocks a human sender (null) under an active fence', async () => {
    const { acquire, gate } = buildFake();
    await acquire();
    await expect(gate({ senderAgentId: null })).rejects.toMatchObject({
      code: 'mailbox_fenced',
    });
  });

  it('allowed exact send consumes the fence; a second send is blocked', async () => {
    const { state, acquire, gate, ops } = buildFake();
    await acquire();
    await expect(gate()).resolves.toBeUndefined();
    expect(state.fence).toMatchObject({
      state: 'sealed',
      consumed_message_id: MESSAGE,
    });
    const status = await ops.status(RECIPIENT, TENANT);
    expect(status.fence).toMatchObject({
      state: 'sealed',
      consumedMessageId: MESSAGE,
    });
    await expect(gate()).rejects.toMatchObject({ code: 'mailbox_fenced' });
  });

  it('expired fence still blocks enqueue until released (R2 fail-closed)', async () => {
    const { state, acquire, gate, ops } = buildFake();
    await acquire();
    state.now = new Date(state.now.getTime() + 601_000);
    // Foreign send and even the exact allowed pair are rejected
    // after expiry; only explicit epoch release reopens the mailbox.
    await expect(gate({ senderAgentId: FOREIGN }))
      .rejects.toMatchObject({ code: 'mailbox_fenced' });
    await expect(gate()).rejects.toMatchObject({ code: 'mailbox_fenced' });
    expect(state.fence?.state).toBe('open');
    await ops.release(RECIPIENT, TENANT, 1);
    await expect(gate({ senderAgentId: FOREIGN })).resolves.toBeUndefined();
  });
});

describe('assertMailboxNotFenced (redeliver path)', () => {
  it('allows unfenced, blocks under an active fence', async () => {
    const { acquire, manager } = buildFake();
    await expect(
      assertMailboxNotFenced(manager as never, TENANT, RECIPIENT),
    ).resolves.toBeUndefined();
    await acquire();
    await expect(
      assertMailboxNotFenced(manager as never, TENANT, RECIPIENT),
    ).rejects.toMatchObject({ code: 'mailbox_fenced', status: 409 });
  });

  it('expired unreleased fence still blocks redeliver (R2)', async () => {
    const { state, acquire, manager, ops } = buildFake();
    await acquire();
    state.now = new Date(state.now.getTime() + 601_000);
    await expect(
      assertMailboxNotFenced(manager as never, TENANT, RECIPIENT),
    ).rejects.toMatchObject({ code: 'mailbox_fenced', status: 409 });
    await ops.release(RECIPIENT, TENANT, 1);
    await expect(
      assertMailboxNotFenced(manager as never, TENANT, RECIPIENT),
    ).resolves.toBeUndefined();
  });
});

describe('MailboxFenceOps.status/release', () => {
  it('status is passive and returns fence + counts in one snapshot', async () => {
    const { state, acquire, ops } = buildFake();
    await acquire();
    state.counts = { pending: 3, claimed: 1, deadLetter: 2 };
    state.statements.length = 0;
    const res = await ops.status(RECIPIENT, TENANT);
    expect(res.counts).toEqual({ pending: 3, claimed: 1, deadLetter: 2 });
    expect(res.fence?.state).toBe('open');
    expect(res.snapshotAt).toBe('2026-12-30T12:00:00.000Z');
    expect(state.statements).toHaveLength(1);
    expect(state.statements[0].trimStart()).toMatch(/^SELECT\b/);
  });

  it('status with no fence returns fence null', async () => {
    const { ops } = buildFake();
    const res = await ops.status(RECIPIENT, TENANT);
    expect(res.fence).toBeNull();
    expect(res.counts).toEqual({ pending: 0, claimed: 0, deadLetter: 0 });
  });

  it('release requires the exact epoch', async () => {
    const { acquire, ops } = buildFake();
    await acquire();
    await expect(ops.release(RECIPIENT, TENANT, 99)).rejects.toMatchObject({
      code: 'mailbox_fence_epoch_mismatch',
      status: 409,
    });
    const res = await ops.release(RECIPIENT, TENANT, 1);
    expect(res.fence?.state).toBe('released');
    await expect(ops.release(RECIPIENT, TENANT, 1)).rejects.toMatchObject({
      code: 'mailbox_fence_epoch_mismatch',
    });
  });
});

describe('MailboxFenceController', () => {
  const agent = { agentId: RECIPIENT, tenantId: TENANT, handle: 'muse-x' } as never;

  it('derives recipient+tenant from the token only', async () => {
    const queue = {
      acquireMailboxFence: jest.fn(async () => ({})),
      mailboxFenceStatus: jest.fn(async () => ({})),
      releaseMailboxFence: jest.fn(async () => ({})),
    };
    const c = new MailboxFenceController(queue as never);
    await c.acquire(agent, {}, {
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      ttlSeconds: 600,
    });
    expect(queue.acquireMailboxFence).toHaveBeenCalledWith(RECIPIENT, TENANT, {
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      ttlSeconds: 600,
    });
    await c.status(agent, {});
    await c.release(agent, {}, { epoch: 1 });
    expect(queue.releaseMailboxFence).toHaveBeenCalledWith(RECIPIENT, TENANT, 1);
  });

  it('rejects extra query/body fields strictly', () => {
    const queue = {
      acquireMailboxFence: jest.fn(),
      mailboxFenceStatus: jest.fn(),
      releaseMailboxFence: jest.fn(),
    };
    const c = new MailboxFenceController(queue as never);
    const body = {
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      ttlSeconds: 600,
    };
    for (const call of [
      () => c.acquire(agent, { recipientAgentId: FOREIGN }, body),
      () => c.acquire(agent, {}, { ...body, recipientAgentId: FOREIGN }),
      () => c.acquire(agent, {}, { allowedSenderAgentId: SENDER }),
      () => c.status(agent, { tenantId: TENANT }),
      () => c.release(agent, {}, { epoch: 1, recipientAgentId: FOREIGN }),
      () => c.release(agent, { epoch: '1' }, { epoch: 1 }),
    ]) {
      expect(call).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    }
    expect(queue.acquireMailboxFence).not.toHaveBeenCalled();
  });

  it('is behind bearer + reject-viewer guards like /queue', () => {
    const guards = Reflect.getMetadata('__guards__', MailboxFenceController) ?? [];
    expect(guards.map((g: { name: string }) => g.name)).toEqual([
      'BearerAuthGuard',
      'RejectViewerGuard',
    ]);
  });
});
