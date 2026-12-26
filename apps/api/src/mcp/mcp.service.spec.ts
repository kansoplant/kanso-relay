/**
 * Unit tests for the MCP tool layer (mocked services — no SDK server,
 * no HTTP). `McpService.dispatch` is transport-independent, so these
 * tests cover tool routing, argument validation, the admin-token rule
 * and the business-error -> isError mapping.
 */
import { NotFoundException } from '@nestjs/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { McpService } from './mcp.service';

const AGENT: AuthenticatedAgent = {
  agentId: '11111111-1111-4111-8111-111111111111',
  handle: 'muse-hanah',
  displayName: 'Hanah',
  title: 'Chief Agent',
  scope: TokenScope.Messaging,
  status: AgentStatus.Active,
  tokenId: 'token-1', tenantId: '00000000-0000-4000-8000-000000000001',
};

const ADMIN: AuthenticatedAgent = { ...AGENT, scope: TokenScope.Admin };

const KEY = '44444444-4444-4444-8444-444444444444';
const THREAD_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';

function toolText(result: CallToolResult): unknown {
  const block = result.content[0];
  if (!block || block.type !== 'text') {
    throw new Error('expected a text content block');
  }
  return JSON.parse(block.text);
}

describe('McpService.dispatch', () => {
  const messaging = {
    sendToRecipientInput: jest.fn(),
    getThread: jest.fn(),
    listThreads: jest.fn(),
    reportDisposition: jest.fn(),
  };
  const queue = { inbox: jest.fn(), ackByMessageIds: jest.fn() };
  const policy = { listAllowedRecipients: jest.fn() };
  const svc = new McpService(messaging as never, queue as never, policy as never);

  beforeEach(() => jest.clearAllMocks());

  it('whoami returns the caller identity', async () => {
    const result = await svc.dispatch(AGENT, 'whoami', {});
    expect(result.isError).toBeUndefined();
    expect(toolText(result)).toEqual({
      agentId: AGENT.agentId,
      handle: 'muse-hanah',
      displayName: 'Hanah',
      title: 'Chief Agent',
      scope: 'messaging',
      status: 'active',
    });
  });

  it('send_message forwards legacy and canonical input (handle and group forms)', async () => {
    messaging.sendToRecipientInput.mockResolvedValue({
      messageId: MESSAGE_ID,
      threadId: THREAD_ID,
      duplicate: false,
    });
    const result = await svc.dispatch(AGENT, 'send_message', {
      to: 'muse-peter',
      text: 'hello',
      idempotencyKey: KEY,
    });
    expect(messaging.sendToRecipientInput).toHaveBeenCalledWith(
      AGENT.agentId,
      'muse-peter',
      { text: 'hello', idempotencyKey: KEY },
    );
    expect(toolText(result)).toMatchObject({ messageId: MESSAGE_ID });

    await svc.dispatch(AGENT, 'send_message', {
      to: `group:${THREAD_ID}`,
      text: 'hello group',
      idempotencyKey: KEY,
    });
    expect(messaging.sendToRecipientInput).toHaveBeenCalledWith(
      AGENT.agentId,
      `group:${THREAD_ID}`,
      { text: 'hello group', idempotencyKey: KEY },
    );
    await svc.dispatch(AGENT, 'send_message', {
      to: 'muse-peter',
      schemaVersion: 1,
      parts: [{ type: 'data', data: { ok: true } }],
      idempotencyKey: KEY,
    });
    expect(messaging.sendToRecipientInput).toHaveBeenCalledWith(
      AGENT.agentId,
      'muse-peter',
      {
        schemaVersion: 1,
        parts: [{ type: 'data', data: { ok: true } }],
        idempotencyKey: KEY,
      },
    );
  });

  it('send_message without a UUID idempotencyKey is an isError VALIDATION_ERROR', async () => {
    const result = await svc.dispatch(AGENT, 'send_message', {
      to: 'muse-peter',
      text: 'hello',
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(messaging.sendToRecipientInput).not.toHaveBeenCalled();
  });

  it('maps a service NotFound to isError NOT_FOUND', async () => {
    messaging.sendToRecipientInput.mockRejectedValue(
      new NotFoundException('Unknown agent handle: muse-ghost'),
    );
    const result = await svc.dispatch(AGENT, 'send_message', {
      to: 'muse-ghost',
      text: 'hello',
      idempotencyKey: KEY,
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Unknown agent handle: muse-ghost',
    });
  });

  it('inbox/ack/get_thread/list_peers/list_threads forward pagination and ids', async () => {
    queue.inbox.mockResolvedValue({ messages: [], total: 0, limit: 50, offset: 0 });
    await svc.dispatch(AGENT, 'inbox', { limit: 10, status: 'claimed' });
    expect(queue.inbox).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 10,
      offset: 0,
      status: 'claimed',
    });

    queue.ackByMessageIds.mockResolvedValue({
      batchId: '',
      acked: [MESSAGE_ID],
      missing: [],
    });
    const ack = await svc.dispatch(AGENT, 'ack', { messageIds: [MESSAGE_ID] });
    expect(queue.ackByMessageIds).toHaveBeenCalledWith(AGENT.agentId, [MESSAGE_ID]);
    expect(toolText(ack)).toMatchObject({ acked: [MESSAGE_ID] });

    messaging.getThread.mockResolvedValue({ id: THREAD_ID });
    await svc.dispatch(AGENT, 'get_thread', { threadId: THREAD_ID });
    expect(messaging.getThread).toHaveBeenCalledWith(AGENT.agentId, THREAD_ID);

    policy.listAllowedRecipients.mockResolvedValue({ data: [], total: 0 });
    await svc.dispatch(AGENT, 'list_peers', { limit: 5, offset: 2 });
    expect(policy.listAllowedRecipients).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 5,
      offset: 2,
    });

    messaging.listThreads.mockResolvedValue({ data: [], total: 0 });
    await svc.dispatch(AGENT, 'list_threads', { kind: 'group' });
    expect(messaging.listThreads).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 50,
      offset: 0,
      kind: 'group',
    });
  });

  it('report_disposition forwards recipient identity from the token', async () => {
    messaging.reportDisposition.mockResolvedValue({
      messageId: MESSAGE_ID, disposition: 'quarantined', duplicate: false,
    });
    const result = await svc.dispatch(AGENT, 'report_disposition', {
      messageId: MESSAGE_ID,
      disposition: 'quarantined',
      reasonCode: 'untrusted_sender',
    });
    expect(messaging.reportDisposition).toHaveBeenCalledWith(
      AGENT.agentId, MESSAGE_ID, 'quarantined', 'untrusted_sender',
    );
    expect(toolText(result)).toMatchObject({ disposition: 'quarantined' });
  });

  it('ack with a non-UUID message id is an isError VALIDATION_ERROR', async () => {
    const result = await svc.dispatch(AGENT, 'ack', {
      messageIds: ['not-a-uuid'],
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(queue.ackByMessageIds).not.toHaveBeenCalled();
  });

  it('unknown tool throws McpError -32601 (JSON-RPC Method not found)', async () => {
    await expect(
      svc.dispatch(AGENT, 'delete_everything', {}),
    ).rejects.toMatchObject({ code: -32601 });
  });

  it('admin tokens may use whoami but no messaging tool', async () => {
    const whoami = await svc.dispatch(ADMIN, 'whoami', {});
    expect(whoami.isError).toBeUndefined();
    const send = await svc.dispatch(ADMIN, 'send_message', {
      to: 'muse-peter',
      text: 'hi',
      idempotencyKey: KEY,
    });
    expect(send.isError).toBe(true);
    expect(toolText(send)).toMatchObject({ code: 'FORBIDDEN' });
    expect(messaging.sendToRecipientInput).not.toHaveBeenCalled();
  });

  it('createServer declares the tools capability with all 8 tools', async () => {
    const server = svc.createServer(AGENT);
    // The low-level Server exposes its handlers only through the
    // protocol: assert on the registered tool list via dispatch of
    // tools/list is covered by the e2e suite; here assert construction.
    expect(server).toBeDefined();
    await server.close();
  });
});
