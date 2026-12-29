/**
 * Unit tests for the REST controllers (mocked services — no HTTP, no DB).
 * Controllers only validate input shape and forward to the service, so
 * these tests assert the forwarding (ids, pagination, status codes)
 * and the 422/403 guards that live in the controller layer.
 */
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import { MessageStatus } from '../database/entities/message.entity';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { MeController } from '../auth/me.controller';
import { MessagesController } from '../messaging/messages.controller';
import { ThreadsController } from '../messaging/threads.controller';
import { QueueController } from '../queue/queue.controller';
import { AdminIdentityController } from '../admin/admin-identity.controller';
import { AdminOperationsController } from '../admin/admin-operations.controller';
import { AdminPolicyController } from '../admin/admin-policy.controller';
import { UnauthorizedError } from '../common/errors';
import { toRelayError } from '../common/relay-error';

/** Assert a controller call rejects with a given Relay error. */
async function expectRelayError(
  // Thunk: the controller throws synchronously while evaluating its
  // arguments (assertUuid/assertEnum run before the service call), so
  // the call itself must happen inside the try.
  run: () => Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  try {
    await run();
  } catch (err) {
    const mapped = toRelayError(err);
    expect(mapped.status).toBe(status);
    expect(mapped.error.code).toBe(code);
    return;
  }
  throw new Error(`expected promise to reject with ${code}`);
}

const AGENT: AuthenticatedAgent = {
  agentId: '11111111-1111-4111-8111-111111111111',
  handle: 'muse-hanah',
  displayName: 'Hanah',
  title: 'Chief Agent',
  scope: TokenScope.Messaging,
  status: AgentStatus.Active,
  tokenId: 'token-1', tenantId: '00000000-0000-4000-8000-000000000001',
};

const ADMIN: AuthenticatedAgent = {
  ...AGENT,
  scope: TokenScope.Admin,
};

const THREAD_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';

function mockRes(): { status: jest.Mock; calls: number[] } {
  const calls: number[] = [];
  const res: { status: jest.Mock; calls: number[] } = {
    status: jest.fn((code: number) => {
      calls.push(code);
      return res;
    }),
    calls,
  };
  return res;
}

describe('MeController', () => {
  it('returns the identity from the verified token', () => {
    const c = new MeController();
    expect(c.getMe(AGENT)).toEqual({
      agentId: AGENT.agentId,
      handle: 'muse-hanah',
      displayName: 'Hanah',
      title: 'Chief Agent',
      scope: 'messaging',
      status: 'active',
    });
  });

  it('throws 401 when no agent is attached (guard bypassed)', () => {
    expect(() => new MeController().getMe(undefined)).toThrow(
      UnauthorizedError,
    );
  });
});

describe('ThreadsController', () => {
  const messaging = {
    createThread: jest.fn(),
    listThreads: jest.fn(),
    getThread: jest.fn(),
    addMember: jest.fn(),
    removeMember: jest.fn(),
  };
  const c = new ThreadsController(messaging as never);

  beforeEach(() => jest.clearAllMocks());

  it('creates a thread with the caller as creator', async () => {
    messaging.createThread.mockResolvedValue({ id: THREAD_ID });
    await c.createThread(AGENT, {
      kind: ThreadKind.Group,
      memberHandles: ['muse-peter'],
    });
    expect(messaging.createThread).toHaveBeenCalledWith(
      AGENT.agentId,
      ThreadKind.Group,
      ['muse-peter'],
    );
  });

  it('lists with normalised pagination (limit clamps to 100) and kind filter', async () => {
    messaging.listThreads.mockResolvedValue({ data: [], total: 0 });
    await c.listThreads(AGENT, { limit: '500', offset: '0', kind: 'dm' });
    expect(messaging.listThreads).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 100,
      offset: 0,
      kind: 'dm',
    });
  });

  it('rejects a non-UUID thread id with 422', async () => {
    await expectRelayError(() => c.getThread(AGENT, 'not-a-uuid'), 422, 'VALIDATION_ERROR');
    expect(messaging.getThread).not.toHaveBeenCalled();
  });

  it('rejects an unknown kind with 422', async () => {
    await expectRelayError(() => c.listThreads(AGENT, { kind: 'bogus' }), 422, 'VALIDATION_ERROR');
  });

  it('forwards add/remove member calls', async () => {
    messaging.addMember.mockResolvedValue({ id: 'm1' });
    await c.addMember(AGENT, THREAD_ID, { agentHandle: 'muse-ethan' });
    expect(messaging.addMember).toHaveBeenCalledWith(
      AGENT.agentId,
      THREAD_ID,
      'muse-ethan',
    );
    messaging.removeMember.mockResolvedValue({ removed: true });
    await c.removeMember(AGENT, THREAD_ID, MESSAGE_ID);
    expect(messaging.removeMember).toHaveBeenCalledWith(
      AGENT.agentId,
      THREAD_ID,
      MESSAGE_ID,
    );
  });
});

describe('MessagesController', () => {
  const messaging = {
    sendMessageInput: jest.fn(),
    listMessages: jest.fn(),
    getMessage: jest.fn(),
  };
  const c = new MessagesController(messaging as never);

  beforeEach(() => jest.clearAllMocks());

  it('answers 201 for a new send and 200 for a duplicate', async () => {
    const res = mockRes();
    messaging.sendMessageInput.mockResolvedValue({
      messageId: MESSAGE_ID,
      duplicate: false,
    });
    await c.sendMessage(AGENT, THREAD_ID, { text: 'hi', idempotencyKey: '44444444-4444-4444-8444-444444444444' }, res as never);
    expect(res.calls).toEqual([201]);

    messaging.sendMessageInput.mockResolvedValue({
      messageId: MESSAGE_ID,
      duplicate: true,
    });
    await c.sendMessage(AGENT, THREAD_ID, { text: 'hi', idempotencyKey: '44444444-4444-4444-8444-444444444444' }, res as never);
    expect(res.calls).toEqual([201, 200]);
  });

  it('lists metadata with a status filter', async () => {
    messaging.listMessages.mockResolvedValue({ data: [], total: 0 });
    await c.listMessages(AGENT, THREAD_ID, { status: 'queued' });
    expect(messaging.listMessages).toHaveBeenCalledWith(
      AGENT.agentId,
      THREAD_ID,
      { limit: 50, offset: 0, status: MessageStatus.Queued },
    );
  });

  it('rejects an unknown message status with 422', async () => {
    await expectRelayError(
      () => c.listMessages(AGENT, THREAD_ID, { status: 'nope' }),
      422,
      'VALIDATION_ERROR',
    );
  });
});

describe('QueueController', () => {
  const queue = {
    listEntries: jest.fn(),
    claim: jest.fn(),
    ack: jest.fn(),
    requeueExpired: jest.fn(),
  };
  const c = new QueueController(queue as never);

  beforeEach(() => jest.clearAllMocks());

  it('defaults GET /queue to status pending', async () => {
    queue.listEntries.mockResolvedValue({ data: [], total: 0 });
    await c.listQueue(AGENT, {});
    expect(queue.listEntries).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 50,
      offset: 0,
      status: QueueEntryStatus.Pending,
    });
  });

  it('forbids reading another agent mailbox by handle', async () => {
    await expectRelayError(
      () => c.listQueue(AGENT, { recipientHandle: 'muse-peter' }),
      403,
      'FORBIDDEN',
    );
    expect(queue.listEntries).not.toHaveBeenCalled();
  });

  it('forwards claim/ack/requeue to the service', async () => {
    queue.claim.mockResolvedValue({ count: 0 });
    await c.claim(AGENT, { limit: 10 });
    expect(queue.claim).toHaveBeenCalledWith(AGENT.agentId, 10, undefined);
    queue.ack.mockResolvedValue({ acked: [], missing: [] });
    await c.ack(AGENT, {
      batchId: '55555555-5555-4555-8555-555555555555',
      entryIds: ['66666666-6666-4666-8666-666666666666'],
    });
    expect(queue.ack).toHaveBeenCalledWith(
      AGENT.agentId,
      '55555555-5555-4555-8555-555555555555',
      ['66666666-6666-4666-8666-666666666666'],
    );
    queue.requeueExpired.mockResolvedValue({ requeued: 1, deadLettered: 0 });
    await expect(c.requeueExpired(AGENT)).resolves.toEqual({
      requeued: 1,
      deadLettered: 0,
    });
  });
});

describe('Admin controllers', () => {
  const agents = {
    createAgent: jest.fn(),
    listAgents: jest.fn(),
    getAgent: jest.fn(),
    updateAgent: jest.fn(),
  };
  const tokens = {
    issueToken: jest.fn(),
    listTokens: jest.fn(),
    rotateToken: jest.fn(),
    revokeToken: jest.fn(),
  };
  const queue = { queueDepth: jest.fn(), listDeadLetter: jest.fn() };
  const audit = { list: jest.fn() };
  const admin = { purgeMessage: jest.fn(), inspectMessage: jest.fn() };
  const policy = {
    listAllowlist: jest.fn(),
    addAllowlistEntry: jest.fn(),
    removeAllowlistEntry: jest.fn(),
  };
  const messaging = {
    listAllThreads: jest.fn(),
    getThreadAsAdmin: jest.fn(),
    listMessagesAsAdmin: jest.fn(),
  };
  const identity = new AdminIdentityController(
    agents as never,
    tokens as never,
  );
  const policyController = new AdminPolicyController(
    queue as never,
    policy as never,
    messaging as never,
  );
  const operations = new AdminOperationsController(
    audit as never,
    admin as never,
  );

  beforeEach(() => jest.clearAllMocks());

  it('creates an agent with the admin as audit actor', async () => {
    agents.createAgent.mockResolvedValue({ id: 'a1' });
    await identity.createAgent(ADMIN, {
      handle: 'muse-peter',
      displayName: 'Peter',
      title: 'Content Marketing Specialist',
    });
    expect(agents.createAgent).toHaveBeenCalledWith({
      handle: 'muse-peter',
      displayName: 'Peter',
      title: 'Content Marketing Specialist',
      tenantId: '00000000-0000-4000-8000-000000000001',
      actor: 'muse-hanah',
      actorAgentId: ADMIN.agentId,
    });
  });

  it('issues/rotates/revokes tokens through the tokens service', async () => {
    tokens.issueToken.mockResolvedValue({ token: 'kr_x' });
    await identity.issueToken(ADMIN, THREAD_ID, { scope: TokenScope.Messaging });
    expect(tokens.issueToken).toHaveBeenCalledWith(THREAD_ID, {
      tenantId: ADMIN.tenantId,
      scope: 'messaging',
      expiresAt: undefined,
      actor: 'muse-hanah',
      actorAgentId: ADMIN.agentId,
    });
    tokens.rotateToken.mockResolvedValue({ token: 'kr_y' });
    await identity.rotateToken(ADMIN, MESSAGE_ID);
    expect(tokens.rotateToken).toHaveBeenCalledWith(
      MESSAGE_ID,
      'muse-hanah',
      ADMIN.agentId,
      ADMIN.tenantId,
    );
    tokens.revokeToken.mockResolvedValue({ id: MESSAGE_ID });
    await identity.revokeToken(ADMIN, MESSAGE_ID);
    expect(tokens.revokeToken).toHaveBeenCalledWith(
      MESSAGE_ID,
      'muse-hanah',
      ADMIN.agentId,
      ADMIN.tenantId,
    );
  });

  it('passes audit-log filters through', async () => {
    audit.list.mockResolvedValue({ data: [], total: 0 });
    await operations.listAuditLogs(ADMIN as never, {
      actor: 'muse-hanah',
      action: 'token.issue',
      from: '2026-12-07T00:00:00.000Z',
    });
    expect(audit.list).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'muse-hanah',
        action: 'token.issue',
        from: '2026-12-07T00:00:00.000Z',
        limit: 50,
        offset: 0,
      }),
    );
  });

  it('purge/inspect require a reason and forward the admin identity', async () => {
    admin.purgeMessage.mockResolvedValue({ purged: true, messageId: MESSAGE_ID });
    await operations.purgeMessage(ADMIN, MESSAGE_ID, { reason: 'Owner request' });
    expect(admin.purgeMessage).toHaveBeenCalledWith(
      MESSAGE_ID,
      'Owner request',
      ADMIN,
    );
    admin.inspectMessage.mockResolvedValue({ id: MESSAGE_ID, text: 'x' });
    await operations.inspectMessage(ADMIN, MESSAGE_ID, { reason: 'Debug stuck message' });
    expect(admin.inspectMessage).toHaveBeenCalledWith(
      MESSAGE_ID,
      'Debug stuck message',
      ADMIN,
    );
  });

  it('allowlist admin endpoints forward to PolicyService with the admin identity', async () => {
    policy.listAllowlist.mockResolvedValue({ data: [], total: 0 });
    await policyController.listAllowlist(ADMIN, { senderAgentId: AGENT.agentId, limit: '10' });
    expect(policy.listAllowlist).toHaveBeenCalledWith(
      AGENT.agentId,
      expect.objectContaining({ limit: 10, offset: 0 }),
    );
    policy.addAllowlistEntry.mockResolvedValue({ id: 'e1' });
    await policyController.addAllowlist(ADMIN, {
      senderAgentId: ADMIN.agentId,
      recipientAgentId: AGENT.agentId,
    });
    expect(policy.addAllowlistEntry).toHaveBeenCalledWith(
      ADMIN.agentId,
      AGENT.agentId,
      'muse-hanah',
      ADMIN.agentId,
      ADMIN.tenantId,
    );
    policy.removeAllowlistEntry.mockResolvedValue({ removed: true });
    await policyController.removeAllowlist(ADMIN, ADMIN.agentId, AGENT.agentId);
    expect(policy.removeAllowlistEntry).toHaveBeenCalledWith(
      ADMIN.agentId,
      AGENT.agentId,
      'muse-hanah',
      ADMIN.agentId,
      ADMIN.tenantId,
    );
  });

  it('allowlist list rejects a non-UUID senderAgentId with 422', () => {
    let thrown: unknown;
    try {
      policyController.listAllowlist(ADMIN, { senderAgentId: 'not-a-uuid' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ status: 422 });
    expect(policy.listAllowlist).not.toHaveBeenCalled();
  });

  it('admin thread endpoints forward to MessagingService without a membership check (M5, ADR-0013)', async () => {
    messaging.listAllThreads.mockResolvedValue({ data: [], total: 0 });
    await policyController.listAllThreads(ADMIN, { kind: 'group', limit: '10' });
    expect(messaging.listAllThreads).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'group', limit: 10, offset: 0 }),
    );
    messaging.getThreadAsAdmin.mockResolvedValue({ id: THREAD_ID });
    await expect(policyController.getThreadAsAdmin(ADMIN, THREAD_ID)).resolves.toEqual({
      id: THREAD_ID,
    });
    expect(messaging.getThreadAsAdmin).toHaveBeenCalledWith(THREAD_ID, ADMIN.tenantId);
    messaging.listMessagesAsAdmin.mockResolvedValue({ data: [], total: 0 });
    await policyController.listThreadMessagesAsAdmin(ADMIN, THREAD_ID, { status: 'acked' });
    expect(messaging.listMessagesAsAdmin).toHaveBeenCalledWith(
      THREAD_ID,
      expect.objectContaining({ status: 'acked', limit: 50, offset: 0 }),
    );
  });

  it('admin thread endpoints reject a non-UUID id with 422', () => {
    let thrown: unknown;
    try {
      policyController.getThreadAsAdmin(ADMIN, 'not-a-uuid');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ status: 422 });
    expect(messaging.getThreadAsAdmin).not.toHaveBeenCalled();
  });
});
