/**
 * MCP Phase-1 parity tests (spec-first, simulated data only).
 *
 * Goal: an MCP-only agent must be able to run the same receive loop as
 * a REST agent — claim a batch, renew its lease, page its inbox and
 * ack — and send canonical file/image *references* through
 * `send_message` under exactly the REST rules.
 *
 * Expected Phase-1 contract pinned here (REST equivalents in
 * `queue.controller.ts` / `messages.controller.ts`):
 * - `tools/list` exposes 10 tools: the current 8 plus
 *   `claim_messages` (REST `POST /queue/claim`) and `renew_lease`
 *   (REST `POST /queue/renew`).
 * - `claim_messages { limit? }` — limit integer 1..100, omitted means
 *   "all pending up to 100" (REST `ClaimDto`); forwards to
 *   `QueueService.claim(callerAgentId, limit)` and returns the
 *   `ClaimResponse` (`batchId`, `leaseSeconds`, `leasedUntil`,
 *   `entries`, `messages`, `count`) unchanged.
 * - `renew_lease { batchId }` — batchId UUID required (REST
 *   `RenewDto`); forwards to `QueueService.renew(callerAgentId,
 *   batchId)` and returns the `RenewResponse` unchanged.
 * - `inbox { limit?, offset?, status? }` — offset integer >= 0,
 *   default 0, forwarded to `QueueService.inbox` (REST `GET /queue`
 *   pagination parity); pages are disjoint slices of one ordered
 *   result with a stable `total`.
 * - `send_message` canonical parts may reference an already-uploaded
 *   asset (`file`/`image` part: `assetId`, `filename`, `mimeType`,
 *   `sizeBytes`, `sha256`, image `width`/`height`). No binary payload
 *   ever rides in the tool call: extra binary fields (`base64`,
 *   `data`, `content`, ...) are rejected, and while the canonical
 *   write gate is disabled the send is blocked before any recipient
 *   lookup or persistence — the same gate REST sends hit.
 * - Admin tokens stay `whoami`-only; the new tools are agent tools.
 *
 * Until the core owner lands the implementation, the claim/renew,
 * inbox-offset and tools/list cases FAIL by design (unknown tool
 * -32601, offset dropped, 8 tools). The file/image gate cases run
 * against the real `MessagingService` (fake DB) and already pass:
 * they pin behaviour the integration must not regress.
 *
 * ES-21: test file, one scenario group, under the 600-line ceiling.
 * ES-22: tests only — no production logic lives here.
 */
import { randomBytes } from 'node:crypto';
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { CryptoService } from '../crypto/crypto.service';
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import { MessagingService } from '../messaging/messaging.service';
import {
  createFakeAgents,
  createFakeAudit,
  createFakeDb,
  createFakePolicy,
} from '../testing/fake-datasource';
import { McpService } from './mcp.service';
import { MCP_TOOLS } from './tools';

const AGENT: AuthenticatedAgent = {
  agentId: '11111111-1111-4111-8111-111111111111',
  handle: 'muse-hanah',
  displayName: 'Hanah',
  title: 'Chief Agent',
  scope: TokenScope.Messaging,
  status: AgentStatus.Active,
  tokenId: 'token-1',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const ADMIN: AuthenticatedAgent = { ...AGENT, scope: TokenScope.Admin };
const PEER = { id: '22222222-2222-4222-8222-222222222222', handle: 'muse-peter' };
const KEY = '44444444-4444-4444-8444-444444444444';
const BATCH_ID = '55555555-5555-4555-8555-555555555555';
const ENTRY_ID = '66666666-6666-4666-8666-666666666666';
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
const ASSET_ID = '77777777-7777-4777-8777-777777777777';
const SHA256 = 'a'.repeat(64);

const FILE_PART = {
  type: 'file',
  assetId: ASSET_ID,
  filename: 'report.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 12_345,
  sha256: SHA256,
};
const IMAGE_PART = {
  type: 'image',
  assetId: ASSET_ID,
  filename: 'photo.png',
  mimeType: 'image/png',
  sizeBytes: 67_890,
  sha256: SHA256,
  width: 800,
  height: 600,
};

function toolText(result: CallToolResult): Record<string, unknown> {
  const block = result.content[0];
  if (!block || block.type !== 'text') {
    throw new Error('expected a text content block');
  }
  return JSON.parse(block.text) as Record<string, unknown>;
}

function buildMocked() {
  const messaging = {
    sendToRecipientInput: jest.fn(),
    getThread: jest.fn(),
    listThreads: jest.fn(),
    reportDisposition: jest.fn(),
  };
  const queue = {
    inbox: jest.fn(),
    ackByMessageIds: jest.fn(),
    claim: jest.fn(),
    renew: jest.fn(),
  };
  const policy = { listAllowedRecipients: jest.fn() };
  const svc = new McpService(
    messaging as never,
    queue as never,
    policy as never,
  );
  return { svc, messaging, queue, policy };
}

const ORIGINAL_GATE = process.env.CANONICAL_WRITES_ENABLED;
afterEach(() => {
  if (ORIGINAL_GATE === undefined) {
    delete process.env.CANONICAL_WRITES_ENABLED;
  } else {
    process.env.CANONICAL_WRITES_ENABLED = ORIGINAL_GATE;
  }
});

describe('MCP Phase-1 parity: tools/list count and schema', () => {
  const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

  it('exposes exactly 11 tools (10 previous + resolve_decision)', () => {
    expect(MCP_TOOLS).toHaveLength(11);
    expect([...byName.keys()].sort()).toEqual([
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
  });

  it('every tool carries an object inputSchema', () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe('object');
      expect(typeof tool.inputSchema.properties).toBe('object');
    }
  });

  it('claim_messages schema mirrors REST ClaimDto (limit 1..100, optional)', () => {
    const schema = byName.get('claim_messages' as never)?.inputSchema;
    expect(schema).toBeDefined();
    expect(schema?.required ?? []).not.toContain('limit');
    expect(schema?.properties.limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 100,
    });
  });

  it('renew_lease schema mirrors REST RenewDto (batchId required)', () => {
    const schema = byName.get('renew_lease' as never)?.inputSchema;
    expect(schema).toBeDefined();
    expect(schema?.required).toContain('batchId');
    expect(schema?.properties.batchId).toMatchObject({ type: 'string' });
  });

  it('inbox schema gains offset (integer >= 0, default 0)', () => {
    const schema = byName.get('inbox')?.inputSchema;
    expect(schema?.properties.offset).toMatchObject({
      type: 'integer',
      minimum: 0,
      default: 0,
    });
    expect(schema?.properties.limit).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 100,
    });
    expect(schema?.required ?? []).not.toContain('offset');
  });

  it('send_message schema documents file/image asset references, no binary', () => {
    const schema = byName.get('send_message')?.inputSchema;
    expect(schema?.required).toEqual(
      expect.arrayContaining(['to', 'idempotencyKey']),
    );
    const partsJson = JSON.stringify(schema?.properties.parts ?? {});
    for (const token of ['file', 'image', 'assetId']) {
      expect(partsJson).toContain(token);
    }
    // No top-level binary carrier may be offered by the schema.
    for (const field of ['base64', 'binary', 'content', 'bytes', 'data']) {
      expect(schema?.properties).not.toHaveProperty(field);
    }
  });

  it('legacy text schema requires non-whitespace, like a canonical text part', () => {
    const schema = byName.get('send_message')?.inputSchema;
    const legacy = schema?.properties.text as
      | { type?: string; pattern?: string }
      | undefined;
    expect(legacy).toMatchObject({ type: 'string', pattern: '\\S' });
    // Same constraint the canonical text part publishes.
    const parts = schema?.properties.parts as {
      items?: { oneOf?: Array<Record<string, unknown>> };
    };
    const textPart = parts.items?.oneOf?.[0] as {
      properties?: { text?: { pattern?: string } };
    };
    expect(textPart.properties?.text?.pattern).toBe(legacy?.pattern);
    const re = new RegExp(legacy?.pattern ?? '');
    for (const bad of ['', '   ', '\n\t ']) {
      expect(re.test(bad)).toBe(false);
    }
    expect(re.test(' a ')).toBe(true);
  });
});

describe('MCP Phase-1 parity: claim_messages', () => {
  it('forwards limit and returns the ClaimResponse unchanged', async () => {
    const { svc, queue } = buildMocked();
    const claimResponse = {
      batchId: BATCH_ID,
      leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:05:00.000Z',
      entries: [{ id: ENTRY_ID, messageId: MESSAGE_ID, batchId: BATCH_ID }],
      messages: [{ id: MESSAGE_ID, text: 'hello' }],
      count: 1,
    };
    queue.claim.mockResolvedValue(claimResponse);

    const result = await svc.dispatch(AGENT, 'claim_messages', { limit: 5 });

    expect(result.isError).toBeUndefined();
    expect(queue.claim).toHaveBeenCalledWith(AGENT.agentId, 5);
    expect(toolText(result)).toEqual(claimResponse);
  });

  it('omitted limit claims all pending (undefined or the 100 cap)', async () => {
    const { svc, queue } = buildMocked();
    queue.claim.mockResolvedValue({
      batchId: BATCH_ID,
      leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:05:00.000Z',
      entries: [],
      messages: [],
      count: 0,
    });

    const result = await svc.dispatch(AGENT, 'claim_messages', {});

    expect(result.isError).toBeUndefined();
    expect(queue.claim).toHaveBeenCalledTimes(1);
    const [agentId, limit] = queue.claim.mock.calls[0] as [string, unknown];
    expect(agentId).toBe(AGENT.agentId);
    expect(limit === undefined || limit === 100).toBe(true);
  });

  it.each([0, 101, -1, 1.5, '5'])(
    'rejects invalid limit %p before touching the queue',
    async (limit) => {
      const { svc, queue } = buildMocked();
      const result = await svc.dispatch(AGENT, 'claim_messages', { limit });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(queue.claim).not.toHaveBeenCalled();
    },
  );

  it('admin tokens cannot claim', async () => {
    const { svc, queue } = buildMocked();
    const result = await svc.dispatch(ADMIN, 'claim_messages', {});
    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({ code: 'FORBIDDEN' });
    expect(queue.claim).not.toHaveBeenCalled();
  });
});

describe('MCP Phase-1 parity: renew_lease', () => {
  it('forwards batchId and returns the RenewResponse unchanged', async () => {
    const { svc, queue } = buildMocked();
    const renewResponse = {
      batchId: BATCH_ID,
      leaseSeconds: 300,
      leasedUntil: '2026-12-27T01:10:00.000Z',
      renewed: [ENTRY_ID],
      notRenewable: [],
    };
    queue.renew.mockResolvedValue(renewResponse);

    const result = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });

    expect(result.isError).toBeUndefined();
    expect(queue.renew).toHaveBeenCalledWith(AGENT.agentId, BATCH_ID);
    expect(toolText(result)).toEqual(renewResponse);
  });

  it.each([{}, { batchId: 'not-a-uuid' }, { batchId: 42 }])(
    'rejects invalid batchId %p before touching the queue',
    async (args) => {
      const { svc, queue } = buildMocked();
      const result = await svc.dispatch(AGENT, 'renew_lease', args);
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(queue.renew).not.toHaveBeenCalled();
    },
  );

  it('maps service failures to isError (unknown batch, dead lease)', async () => {
    const { svc, queue } = buildMocked();
    queue.renew.mockRejectedValueOnce(new NotFoundException('Batch not found'));
    const missing = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(missing.isError).toBe(true);
    expect(toolText(missing)).toMatchObject({ code: 'NOT_FOUND' });

    queue.renew.mockRejectedValueOnce(
      new UnprocessableEntityException('Lease expired'),
    );
    const expired = await svc.dispatch(AGENT, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(expired.isError).toBe(true);
    expect(toolText(expired)).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('admin tokens cannot renew', async () => {
    const { svc, queue } = buildMocked();
    const result = await svc.dispatch(ADMIN, 'renew_lease', {
      batchId: BATCH_ID,
    });
    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({ code: 'FORBIDDEN' });
    expect(queue.renew).not.toHaveBeenCalled();
  });
});

describe('MCP Phase-1 parity: inbox offset/pagination', () => {
  /** Simulated ordered mailbox: the queue mock slices like QueueReads. */
  function buildPagedInbox(total = 5) {
    const built = buildMocked();
    const all = Array.from({ length: total }, (_, i) => ({
      id: `message-${i}`,
      text: `simulated ${i}`,
    }));
    built.queue.inbox.mockImplementation(
      async (
        _agentId: string,
        query: { limit: number; offset: number; status: string },
      ) => ({
        messages: all.slice(query.offset, query.offset + query.limit),
        total,
        limit: query.limit,
        offset: query.offset,
      }),
    );
    return built;
  }

  it('forwards offset and returns disjoint pages with a stable total', async () => {
    const { svc, queue } = buildPagedInbox();

    const page1 = toolText(
      await svc.dispatch(AGENT, 'inbox', { limit: 2, offset: 0 }),
    );
    const page2 = toolText(
      await svc.dispatch(AGENT, 'inbox', { limit: 2, offset: 2 }),
    );
    const page3 = toolText(
      await svc.dispatch(AGENT, 'inbox', { limit: 2, offset: 4 }),
    );

    expect(queue.inbox).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 2,
      offset: 2,
      status: 'pending',
    });
    const ids = [page1, page2, page3].flatMap((page) =>
      (page.messages as { id: string }[]).map((m) => m.id),
    );
    expect(ids).toEqual([
      'message-0',
      'message-1',
      'message-2',
      'message-3',
      'message-4',
    ]);
    for (const page of [page1, page2, page3]) {
      expect(page.total).toBe(5);
      expect(page.limit).toBe(2);
    }
    expect(page2.offset).toBe(2);
  });

  it('defaults offset to 0 and keeps the status filter', async () => {
    const { svc, queue } = buildPagedInbox();
    await svc.dispatch(AGENT, 'inbox', { status: 'claimed' });
    expect(queue.inbox).toHaveBeenCalledWith(AGENT.agentId, {
      limit: 50,
      offset: 0,
      status: 'claimed',
    });
  });

  it('offset past the end is an empty page, not an error', async () => {
    const { svc } = buildPagedInbox();
    const result = await svc.dispatch(AGENT, 'inbox', {
      limit: 2,
      offset: 99,
    });
    expect(result.isError).toBeUndefined();
    expect(toolText(result)).toMatchObject({
      messages: [],
      total: 5,
      offset: 99,
    });
  });

  it.each([-1, 1.5, '2'])(
    'rejects invalid offset %p before touching the queue',
    async (offset) => {
      const { svc, queue } = buildMocked();
      const result = await svc.dispatch(AGENT, 'inbox', { offset });
      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(queue.inbox).not.toHaveBeenCalled();
    },
  );
});

describe('MCP Phase-1 parity: send_message file/image references', () => {
  it('forwards a file/image reference part unchanged (no binary added)', async () => {
    const { svc, messaging } = buildMocked();
    messaging.sendToRecipientInput.mockResolvedValue({
      messageId: MESSAGE_ID,
      duplicate: false,
    });

    for (const part of [FILE_PART, IMAGE_PART]) {
      const result = await svc.dispatch(AGENT, 'send_message', {
        to: PEER.handle,
        schemaVersion: 1,
        parts: [{ type: 'text', text: 'see attachment' }, part],
        idempotencyKey: KEY,
      });
      expect(result.isError).toBeUndefined();
      expect(messaging.sendToRecipientInput).toHaveBeenCalledWith(
        AGENT.agentId,
        PEER.handle,
        {
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'see attachment' }, part],
          idempotencyKey: KEY,
        },
      );
    }
  });

  /** Real MessagingService (fake DB) behind the MCP dispatch layer. */
  function buildRealMessaging() {
    const db = createFakeDb();
    const audit = createFakeAudit();
    const agents = createFakeAgents([
      { id: AGENT.agentId, handle: AGENT.handle },
      PEER,
    ]);
    const messaging = new MessagingService(
      db.dataSource as never,
      new CryptoService(randomBytes(32).toString('hex')),
      createFakePolicy(true) as never,
      agents as never,
      audit as never,
    );
    const queue = { inbox: jest.fn(), ackByMessageIds: jest.fn() };
    const policy = { listAllowedRecipients: jest.fn() };
    const svc = new McpService(messaging, queue as never, policy as never);
    return { svc, db, audit, agents };
  }

  it.each([
    ['file', FILE_PART],
    ['image', IMAGE_PART],
  ])(
    'canonical gate blocks a %s reference while disabled, with no side effects',
    async (_kind, part) => {
      delete process.env.CANONICAL_WRITES_ENABLED;
      const { svc, db, audit, agents } = buildRealMessaging();

      const result = await svc.dispatch(AGENT, 'send_message', {
        to: PEER.handle,
        schemaVersion: 1,
        parts: [part],
        idempotencyKey: KEY,
      });

      expect(result.isError).toBe(true);
      // 409 from the gate maps to DUPLICATE_REQUEST (relay-error.ts).
      expect(toolText(result)).toMatchObject({
        code: 'DUPLICATE_REQUEST',
        message: 'Canonical message writes are disabled',
      });
      expect(agents.findByHandle).not.toHaveBeenCalled();
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it.each(['base64', 'data', 'content', 'bytes'])(
    'rejects a file part carrying binary field %p, even with the gate on',
    async (field) => {
      process.env.CANONICAL_WRITES_ENABLED = 'true';
      const { svc, db, audit, agents } = buildRealMessaging();

      const result = await svc.dispatch(AGENT, 'send_message', {
        to: PEER.handle,
        schemaVersion: 1,
        parts: [{ ...FILE_PART, [field]: 'aGVsbG8=' }],
        idempotencyKey: KEY,
      });

      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(agents.findByHandle).not.toHaveBeenCalled();
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it('rejects an image reference whose mimeType is not image/*', async () => {
    process.env.CANONICAL_WRITES_ENABLED = 'true';
    const { svc, db } = buildRealMessaging();

    const result = await svc.dispatch(AGENT, 'send_message', {
      to: PEER.handle,
      schemaVersion: 1,
      parts: [{ ...IMAGE_PART, mimeType: 'application/pdf' }],
      idempotencyKey: KEY,
    });

    expect(result.isError).toBe(true);
    expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(db.dataSource.transaction).not.toHaveBeenCalled();
  });

  it.each(['', '   ', '\n\t '])(
    'runtime rejects legacy text %p, matching the published schema pattern',
    async (text) => {
      const { svc, db, audit, agents } = buildRealMessaging();

      const result = await svc.dispatch(AGENT, 'send_message', {
        to: PEER.handle,
        text,
        idempotencyKey: KEY,
      });

      expect(result.isError).toBe(true);
      expect(toolText(result)).toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(agents.findByHandle).not.toHaveBeenCalled();
      expect(db.dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    },
  );
});
