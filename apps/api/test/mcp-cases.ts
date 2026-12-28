import { randomUUID } from 'node:crypto';
import { RestMcpContext } from './rest-mcp-context';

const MCP_ACCEPT = 'application/json, text/event-stream';

export function registerMcpCases(ctx: RestMcpContext): void {
  it('MCP: no token is 401; initialize negotiates; tools/list has 11 tools', async () => {
    const noAuth = await ctx.mcp('', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(401);
    expect(noAuth.body.error.code).toBe(-32000);
    expect(noAuth.body.error.data.code).toBe('UNAUTHORIZED');

    const init = await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(200);
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.capabilities.tools).toBeDefined();
    expect(init.body.result.serverInfo.name).toBe('kanso-relay');

    // Unknown protocol version falls back to the latest supported.
    const initFuture = await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2099-01-01',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(200);
    expect(initFuture.body.result.protocolVersion).toBe('2025-11-25');

    // Notification (initialized) is accepted with 202 and no body.
    await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }).expect(202);

    const list = await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    }).expect(200);
    expect(
      list.body.result.tools.map((t: { name: string }) => t.name).sort(),
    ).toEqual([
      'ack',
      'claim_messages',
      'get_thread',
      'inbox',
      'list_peers',
      'list_threads',
      'renew_lease',
      'report_disposition',
      'resolve_decision',
      'send_message',
      'whoami',
    ]);
    const byName = new Map<string, Record<string, unknown>>(
      list.body.result.tools.map(
        (t: { name: string; inputSchema: Record<string, unknown> }) =>
          [t.name, t.inputSchema] as const,
      ),
    );
    expect(
      (byName.get('inbox')?.properties as Record<string, unknown>).offset,
    ).toMatchObject({ minimum: 0, default: 0 });
    expect(byName.get('renew_lease')?.required).toEqual(['batchId']);
    const sendParts = (
      byName.get('send_message')?.properties as Record<
        string,
        { items: { oneOf: { properties: { type: { const: string } } }[] } }
      >
    ).parts;
    expect(
      sendParts.items.oneOf.map((part) => part.properties.type.const),
    ).toEqual(['text', 'data', 'file', 'image']);
  });

  it('MCP: whoami, send_message, inbox, ack round-trip over JSON-RPC', async () => {
    const whoami = await ctx.mcpTool(ctx.peterToken, 10, 'whoami', {});
    expect(whoami.isError).toBeUndefined();
    expect(whoami.data).toMatchObject({ handle: 'muse-peter', scope: 'messaging' });

    const key = randomUUID();
    const sent = await ctx.mcpTool(ctx.peterToken, 11, 'send_message', {
      to: 'muse-ethan',
      text: 'Hello Ethan via MCP.',
      idempotencyKey: key,
    });
    expect(sent.isError).toBeUndefined();
    const sentData = sent.data as { messageId: string; duplicate: boolean };
    expect(sentData.duplicate).toBe(false);

    const dup = await ctx.mcpTool(ctx.peterToken, 12, 'send_message', {
      to: 'muse-ethan',
      text: 'Hello Ethan via MCP.',
      idempotencyKey: key,
    });
    expect((dup.data as { duplicate: boolean }).duplicate).toBe(true);

    const inbox = await ctx.mcpTool(ctx.ethanToken, 13, 'inbox', { limit: 10 });
    expect(inbox.isError).toBeUndefined();
    const inboxData = inbox.data as {
      messages: { id: string; text: string }[];
      total: number;
    };
    expect(inboxData.total).toBe(1);
    expect(inboxData.messages[0].id).toBe(sentData.messageId);
    expect(inboxData.messages[0].text).toBe('Hello Ethan via MCP.');

    // MCP `inbox` is read-only — it does not claim (mcp.md §3.3);
    // offset pages past the single pending message.
    const inboxPage2 = await ctx.mcpTool(ctx.ethanToken, 36, 'inbox', {
      limit: 10,
      offset: 1,
    });
    expect(inboxPage2.isError).toBeUndefined();
    expect(inboxPage2.data).toMatchObject({
      messages: [],
      total: 1,
      limit: 10,
      offset: 1,
    });

    // Claim + renew over MCP (ADR-0032): same QueueService as REST
    // POST /queue/claim and /queue/renew, batchId-bound renewal.
    const claim = await ctx.mcpTool(ctx.ethanToken, 37, 'claim_messages', {});
    expect(claim.isError).toBeUndefined();
    const claimData = claim.data as {
      batchId: string;
      leaseSeconds: number;
      count: number;
      entries: { id: string; messageId: string }[];
      messages: { id: string; text: string }[];
    };
    expect(claimData.count).toBe(1);
    expect(claimData.leaseSeconds).toBe(300);
    expect(claimData.entries[0].messageId).toBe(sentData.messageId);
    expect(claimData.messages[0].text).toBe('Hello Ethan via MCP.');

    const renew = await ctx.mcpTool(ctx.ethanToken, 38, 'renew_lease', {
      batchId: claimData.batchId,
    });
    expect(renew.isError).toBeUndefined();
    expect(renew.data).toMatchObject({
      batchId: claimData.batchId,
      leaseSeconds: 300,
      renewed: [claimData.entries[0].id],
      notRenewable: [],
    });

    const renewUnknown = await ctx.mcpTool(ctx.ethanToken, 39, 'renew_lease', {
      batchId: randomUUID(),
    });
    expect(renewUnknown.isError).toBe(true);
    expect(renewUnknown.data).toMatchObject({ code: 'NOT_FOUND' });

    const ack = await ctx.mcpTool(ctx.ethanToken, 14, 'ack', {
      messageIds: [sentData.messageId],
    });
    expect(ack.data).toMatchObject({
      batchId: '',
      acked: [sentData.messageId],
      missing: [],
    });

    const ackAgain = await ctx.mcpTool(ctx.ethanToken, 15, 'ack', {
      messageIds: [sentData.messageId],
    });
    expect(ackAgain.data).toMatchObject({
      acked: [],
      missing: [sentData.messageId],
    });

    const peers = await ctx.mcpTool(ctx.peterToken, 16, 'list_peers', {});
    expect(peers.isError).toBeUndefined();
    const peerHandles = (
      peers.data as { data: { handle: string }[] }
    ).data.map((p) => p.handle);
    expect(peerHandles).toContain('muse-ethan');
    expect(peerHandles).not.toContain('muse-peter');

    const threads = await ctx.mcpTool(ctx.peterToken, 17, 'list_threads', {});
    expect(
      (threads.data as { data: { id: string }[] }).data.map((t) => t.id),
    ).toContain(ctx.dmThreadId);

    const thread = await ctx.mcpTool(ctx.peterToken, 18, 'get_thread', {
      threadId: ctx.dmThreadId,
    });
    expect(thread.data).toMatchObject({ id: ctx.dmThreadId, kind: 'dm' });
  });

  it('MCP: thread: destination, threadKind and disposition (ADR-0031)', async () => {
    const dm = await ctx.http
      .post('/threads')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-ethan'] })
      .expect(201);
    const sent = await ctx.mcpTool(ctx.peterToken, 30, 'send_message', {
      to: `thread:${dm.body.id}`,
      text: 'Reply into the exact DM thread.',
      idempotencyKey: randomUUID(),
    });
    expect(sent.isError).toBeUndefined();
    const { messageId, threadId } = sent.data as {
      messageId: string; threadId: string;
    };
    expect(threadId).toBe(dm.body.id);

    const inbox = await ctx.mcpTool(ctx.ethanToken, 31, 'inbox', {
      limit: 100,
    });
    const messages = (inbox.data as {
      messages: { id: string; threadKind: string }[];
    }).messages;
    expect(messages.find((m) => m.id === messageId)?.threadKind).toBe('dm');

    const reported = await ctx.mcpTool(
      ctx.ethanToken, 32, 'report_disposition', {
        messageId,
        disposition: 'quarantined',
        reasonCode: 'untrusted_sender',
      },
    );
    expect(reported.isError).toBeUndefined();
    expect(reported.data).toMatchObject({
      messageId, disposition: 'quarantined', duplicate: false,
    });
    const again = await ctx.mcpTool(
      ctx.ethanToken, 33, 'report_disposition', {
        messageId,
        disposition: 'quarantined',
        reasonCode: 'untrusted_sender',
      },
    );
    expect(again.data).toMatchObject({ duplicate: true });
    const conflict = await ctx.mcpTool(
      ctx.ethanToken, 34, 'report_disposition', {
        messageId,
        disposition: 'rejected',
        reasonCode: 'untrusted_sender',
      },
    );
    expect(conflict.isError).toBe(true);
    const senderReport = await ctx.mcpTool(
      ctx.peterToken, 35, 'report_disposition', {
        messageId,
        disposition: 'quarantined',
        reasonCode: 'untrusted_sender',
      },
    );
    expect(senderReport.isError).toBe(true);
    expect(senderReport.data).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('MCP: business errors are isError with Relay codes; unknown tool is -32601', async () => {
    const unknownHandle = await ctx.mcpTool(ctx.peterToken, 20, 'send_message', {
      to: 'muse-ghost',
      text: 'hi',
      idempotencyKey: randomUUID(),
    });
    expect(unknownHandle.isError).toBe(true);
    expect(unknownHandle.data).toMatchObject({ code: 'NOT_FOUND' });

    const missingKey = await ctx.mcpTool(ctx.peterToken, 21, 'send_message', {
      to: 'muse-ethan',
      text: 'hi',
    });
    expect(missingKey.isError).toBe(true);
    expect(missingKey.data).toMatchObject({ code: 'VALIDATION_ERROR' });

    const notFound = await ctx.mcpTool(ctx.peterToken, 22, 'get_thread', {
      threadId: randomUUID(),
    });
    expect(notFound.isError).toBe(true);
    expect(notFound.data).toMatchObject({ code: 'NOT_FOUND' });

    const unknown = await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'delete_everything', arguments: {} },
    }).expect(200);
    expect(unknown.body.error.code).toBe(-32601);

    const badMethod = await ctx.mcp(ctx.peterToken, {
      jsonrpc: '2.0',
      id: 24,
      method: 'resources/list',
    }).expect(200);
    expect(badMethod.body.error.code).toBe(-32601);

    // Admin tokens cannot use messaging tools, but whoami works.
    const adminSend = await ctx.mcpTool(ctx.hanahToken, 25, 'send_message', {
      to: 'muse-peter',
      text: 'hi',
      idempotencyKey: randomUUID(),
    });
    expect(adminSend.isError).toBe(true);
    expect(adminSend.data).toMatchObject({ code: 'FORBIDDEN' });
    const adminWhoami = await ctx.mcpTool(ctx.hanahToken, 26, 'whoami', {});
    expect(adminWhoami.isError).toBeUndefined();
    const adminClaim = await ctx.mcpTool(ctx.hanahToken, 40, 'claim_messages', {});
    expect(adminClaim.isError).toBe(true);
    expect(adminClaim.data).toMatchObject({ code: 'FORBIDDEN' });

    // Malformed JSON body is a JSON-RPC parse error (HTTP 400, -32700).
    const malformed = await ctx.req()
      .post('/mcp')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .set('Accept', MCP_ACCEPT)
      .set('Content-Type', 'application/json')
      .send('{"jsonrpc": "2.0", "id": 1, ')
      .expect(400);
    expect(malformed.body.error.code).toBe(-32700);
  });

  // ---- Rate limit (fresh agent, last: it burns its own bucket) -----------

  it('rate limit: 60 req/min/agent, 61st is 429 RATE_LIMITED', async () => {
    const agent = await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'muse-ratelimit', displayName: 'Rate Limit Probe' })
      .expect(201);
    const issued = await ctx.http
      .post(`/admin/agents/${agent.body.id}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(201);
    const token = issued.body.token as string;
    for (let i = 0; i < 60; i++) {
      await ctx.http
        .get('/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
    }
    await ctx.http
      .get('/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(429)
      .expect((res) => expect(res.body.error.code).toBe('RATE_LIMITED'));
  });
}
