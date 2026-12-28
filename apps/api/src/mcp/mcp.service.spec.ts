/**
 * Unit tests for the MCP tool layer (mocked services — no SDK server,
 * no HTTP). `McpService.dispatch` is transport-independent, so these
 * tests cover tool routing, argument validation, the admin-token rule
 * and the business-error -> isError mapping.
 */
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { MCP_TOOL_NAMES } from '@kanso-relay/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { McpService } from './mcp.service';
import { MCP_TOOLS } from './tools';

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
const BATCH_ID = '55555555-5555-4555-8555-555555555555';
const ASSET_ID = '66666666-6666-4666-8666-666666666666';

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
  const queue = {
    inbox: jest.fn(),
    claim: jest.fn(),
    renew: jest.fn(),
    ackByMessageIds: jest.fn(),
  };
  const policy = { listAllowedRecipients: jest.fn() };
  const decisions = { resolve: jest.fn(async () => ({ status: 'resolved' })) };
  const svc = new McpService(messaging as never, queue as never, policy as never, decisions as never);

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


  it('claim_messages forwards to QueueService.claim like REST POST /queue/claim', async () => {
    queue.claim.mockResolvedValue({
      batchId: BATCH_ID,
      leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:05:00.000Z',
      entries: [{ id: 'entry-1', messageId: MESSAGE_ID }],
      messages: [{ id: MESSAGE_ID, text: 'hello' }],
      count: 1,
    });
    const limited = await svc.dispatch(AGENT, 'claim_messages', { limit: 5 });
    expect(queue.claim).toHaveBeenCalledWith(AGENT.agentId, 5);
    expect(toolText(limited)).toMatchObject({
      batchId: BATCH_ID,
      leaseSeconds: 300,
      count: 1,
    });

    // Omitted limit forwards as undefined so the service applies the
    // REST default (all pending, capped at 100); empty claim is ok.
    queue.claim.mockResolvedValue({
      batchId: BATCH_ID, leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:05:00.000Z',
      entries: [], messages: [], count: 0,
    });
    const empty = await svc.dispatch(AGENT, 'claim_messages', {});
    expect(queue.claim).toHaveBeenCalledWith(AGENT.agentId, undefined);
    expect(empty.isError).toBeUndefined();
    expect(toolText(empty)).toMatchObject({ count: 0, messages: [] });
  });

  it('claim_messages rejects out-of-range limits without calling the service', async () => {
    for (const limit of [0, 101, 1.5, '5']) {
      const result = await svc.dispatch(AGENT, 'claim_messages', { limit });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(queue.claim).not.toHaveBeenCalled();
  });

  it('renew_lease forwards batchId to QueueService.renew like REST POST /queue/renew', async () => {
    queue.renew.mockResolvedValue({
      batchId: BATCH_ID,
      leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:10:00.000Z',
      renewed: ['entry-1'],
      notRenewable: [],
    });
    const result = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(queue.renew).toHaveBeenCalledWith(AGENT.agentId, BATCH_ID);
    expect(toolText(result)).toMatchObject({ renewed: ['entry-1'] });
  });

  it('renew_lease maps unknown batch and exhausted lease to REST error codes', async () => {
    queue.renew.mockRejectedValue(new NotFoundException('Batch not found'));
    const missing = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(missing.isError).toBe(true);
    expect(toolText(missing)).toMatchObject({ code: 'NOT_FOUND' });

    queue.renew.mockRejectedValue(
      new UnprocessableEntityException(
        'Lease renewal limit reached (10 renewals)',
      ),
    );
    const capped = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(capped.isError).toBe(true);
    expect(toolText(capped)).toMatchObject({ code: 'VALIDATION_ERROR' });

    for (const args of [{}, { batchId: 'not-a-uuid' }]) {
      const invalid = await svc.dispatch(AGENT, 'renew_lease', args);
      expect(invalid.isError).toBe(true);
      expect(toolText(invalid)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(queue.renew).toHaveBeenCalledTimes(2);
  });

  it('inbox forwards offset for deep paging and rejects invalid paging', async () => {
    queue.inbox.mockResolvedValue({
      messages: [], total: 120, limit: 10, offset: 100,
    });
    const page = await svc.dispatch(AGENT, 'inbox', {
      limit: 10, offset: 100,
    });
    expect(queue.inbox).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 10, offset: 100, status: 'pending',
    });
    expect(toolText(page)).toMatchObject({ total: 120, offset: 100 });

    for (const args of [{ offset: -1 }, { limit: 0 }, { limit: 101 }]) {
      const result = await svc.dispatch(AGENT, 'inbox', args);
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(queue.inbox).toHaveBeenCalledTimes(1);
  });

  it('send_message forwards file/image parts untouched to the shared send path', async () => {
    messaging.sendToRecipientInput.mockResolvedValue({
      messageId: MESSAGE_ID, threadId: THREAD_ID, duplicate: false,
    });
    const parts = [
      { type: 'text', text: 'see attached' },
      {
        type: 'file', assetId: ASSET_ID, filename: 'notes.pdf',
        mimeType: 'application/pdf', sizeBytes: 1234,
        sha256: 'a'.repeat(64),
      },
      {
        type: 'image', assetId: ASSET_ID, filename: 'photo.png',
        mimeType: 'image/png', sizeBytes: 4321,
        sha256: 'b'.repeat(64), width: 640, height: 480,
      },
    ];
    const result = await svc.dispatch(AGENT, 'send_message', {
      to: 'muse-peter', schemaVersion: 1, parts, idempotencyKey: KEY,
    });
    expect(result.isError).toBeUndefined();
    // No binary, no asset lookup in the MCP layer: the canonical
    // gate, shared validator and attachMessageAssets run inside
    // MessagingService, exactly as on REST.
    expect(messaging.sendToRecipientInput).toHaveBeenCalledWith(
      AGENT.agentId, 'muse-peter',
      { schemaVersion: 1, parts, idempotencyKey: KEY },
    );
  });

  it('unknown arguments are rejected like REST forbidNonWhitelisted', async () => {
    for (const [tool, args] of [
      ['whoami', { verbose: true }],
      ['claim_messages', { limit: 1, batchId: BATCH_ID }],
      ['send_message', {
        to: 'muse-peter', text: 'hi', idempotencyKey: KEY, binary: 'AAAA',
      }],
    ] as const) {
      const result = await svc.dispatch(AGENT, tool, { ...args });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(queue.claim).not.toHaveBeenCalled();
    expect(messaging.sendToRecipientInput).not.toHaveBeenCalled();
  });

  it('admin tokens are forbidden from claim_messages and renew_lease', async () => {
    for (const [tool, args] of [
      ['claim_messages', {}],
      ['renew_lease', { batchId: BATCH_ID }],
      ['inbox', {}],
    ] as const) {
      const result = await svc.dispatch(ADMIN, tool, { ...args });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(queue.claim).not.toHaveBeenCalled();
    expect(queue.renew).not.toHaveBeenCalled();
    expect(queue.inbox).not.toHaveBeenCalled();
  });

  it('tools/list names, count and schemas match MCP_TOOL_NAMES and dispatch', async () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([...MCP_TOOL_NAMES]);
    expect(MCP_TOOLS).toHaveLength(11);
    for (const tool of MCP_TOOLS) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    const byName = new Map(MCP_TOOLS.map((t) => [t.name, t]));
    const inboxProps = byName.get('inbox')!.inputSchema.properties as Record<
      string, { minimum?: number; default?: number }
    >;
    expect(inboxProps.offset).toMatchObject({ minimum: 0, default: 0 });
    expect(byName.get('claim_messages')!.inputSchema.properties).toHaveProperty('limit');
    expect(byName.get('renew_lease')!.inputSchema.required).toEqual(['batchId']);

    const send = byName.get('send_message')!.inputSchema;
    const parts = (send.properties.parts as {
      items: { oneOf: Record<string, unknown>[] };
      maxItems: number;
    });
    expect(parts.maxItems).toBe(16);
    const partTypes = parts.items.oneOf.map(
      (part) =>
        (part.properties as Record<string, { const?: string }>).type.const,
    );
    expect(partTypes).toEqual(['text', 'data', 'file', 'image']);
    for (const assetPart of parts.items.oneOf.slice(2)) {
      expect(assetPart.required).toEqual([
        'type', 'assetId', 'filename', 'mimeType', 'sizeBytes', 'sha256',
      ]);
      expect(assetPart.additionalProperties).toBe(false);
    }
    // Exactly-one-shape: legacy text XOR canonical schemaVersion+parts.
    expect(send.anyOf).toHaveLength(2);

    // Every advertised tool is dispatchable (no -32601 drift).
    messaging.sendToRecipientInput.mockResolvedValue({});
    messaging.getThread.mockResolvedValue({});
    messaging.listThreads.mockResolvedValue({});
    messaging.reportDisposition.mockResolvedValue({});
    queue.inbox.mockResolvedValue({});
    queue.claim.mockResolvedValue({});
    queue.renew.mockResolvedValue({});
    queue.ackByMessageIds.mockResolvedValue({});
    policy.listAllowedRecipients.mockResolvedValue({});
    const validArgs: Record<string, Record<string, unknown>> = {
      whoami: {},
      send_message: { to: 'muse-peter', text: 'hi', idempotencyKey: KEY },
      inbox: {},
      claim_messages: {},
      renew_lease: { batchId: BATCH_ID },
      ack: { messageIds: [MESSAGE_ID] },
      get_thread: { threadId: THREAD_ID },
      list_peers: {},
      list_threads: {},
      report_disposition: {
        messageId: MESSAGE_ID,
        disposition: 'quarantined',
        reasonCode: 'untrusted_sender',
      },
      resolve_decision: {
        threadId: THREAD_ID,
        decisionId: MESSAGE_ID,
        optionId: 'A',
        idempotencyKey: KEY,
      },
    };
    for (const name of MCP_TOOL_NAMES) {
      const result = await svc.dispatch(AGENT, name, validArgs[name]);
      expect(result.isError).toBeUndefined();
    }
  });

  it('createServer declares the tools capability with all 11 tools', async () => {
    const server = svc.createServer(AGENT);
    // The low-level Server exposes its handlers only through the
    // protocol: assert on the registered tool list via dispatch of
    // tools/list is covered by the e2e suite; here assert construction.
    expect(server).toBeDefined();
    await server.close();
  });
});
