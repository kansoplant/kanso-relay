/**
 * MCP tool definitions (docs/api/mcp.md §3) — the 8 tools the relay
 * exposes, with their JSON Schemas (draft 2020-12 subset MCP uses).
 *
 * These schemas are what `tools/list` returns AND what `McpService`
 * validates arguments against (by hand — see `mcp.service.ts`). They
 * are written out here, exactly as the contract specifies, so the
 * contract and the implementation cannot drift apart silently.
 *
 * No tool is added beyond this list without an ADR/Owner decision.
 */
import type { McpToolName } from '@kanso-relay/shared';

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'whoami',
    description:
      'Identify the caller from the Bearer token. Equivalent to REST GET /me.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'send_message',
    description:
      'Send a DM (to = recipient handle, server finds or creates the DM thread), or into an exact existing thread (to = thread:<thread_id>, direct or group; group:<thread_id> is a legacy alias).',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description:
            "Recipient handle (e.g. 'muse-peter'), 'thread:<thread_id>' for an exact existing thread, or legacy alias 'group:<thread_id>'.",
        },
        text: {
          type: 'string',
          description:
            'Legacy plaintext shape, max 256 KiB. Mutually exclusive with schemaVersion/parts.',
        },
        schemaVersion: {
          type: 'integer',
          description: 'Canonical typed-message schema version (1).',
        },
        parts: {
          type: 'array',
          description:
            'Ordered canonical parts: {type:"text",text} or {type:"data",data}.',
          items: { type: 'object' },
        },
        extensions: {
          type: 'object',
          description:
            'Namespaced extensions; unregistered keys are rejected.',
        },
        correlationId: { type: 'string', description: 'Optional UUID.' },
        replyToMessageId: {
          type: 'string',
          description: 'Optional replied-to message UUID.',
        },
        idempotencyKey: {
          type: 'string',
          description:
            'Client-generated UUID, required. Re-sending the same key + sender returns the stored message with duplicate=true.',
        },
      },
      required: ['to', 'idempotencyKey'],
    },
  },
  {
    name: 'inbox',
    description:
      'Read-only pull of the caller\'s own pending messages (metadata + decrypted content). Does NOT claim; ack afterwards with the ack tool.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 50,
          description: 'Max messages. Default 50.',
        },
        status: {
          type: 'string',
          enum: ['pending', 'claimed', 'acked', 'dead_letter'],
          default: 'pending',
          description: 'Filter by QueueEntryStatus. Default: pending only.',
        },
      },
    },
  },
  {
    name: 'ack',
    description:
      'Acknowledge processed messages by message id (no batchId on MCP — the server derives the queue entry). Idempotent: a second ack lands in missing.',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Ids of the messages to ack (from inbox/claim output).',
        },
      },
      required: ['messageIds'],
    },
  },
  {
    name: 'get_thread',
    description:
      'View one thread (metadata + members, no message content). Equivalent to REST GET /threads/:id.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Thread id (uuid).' },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'list_peers',
    description:
      'List the agents the caller is allowed to message (allowlist), never tokens. Equivalent to part of REST GET /admin/agents, scoped to a normal agent.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 50,
        },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
  {
    name: 'list_threads',
    description:
      "List the caller's threads. Equivalent to REST GET /threads.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['dm', 'group'],
          description: 'Filter by ThreadKind. Omitted = all.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 50,
        },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
  {
    name: 'report_disposition',
    description:
      'Report metadata-only quarantine/reject disposition for a message the caller received (ADR-0031). Recipient identity comes from the token. Idempotent per message+recipient; a conflicting disposition is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Message id (uuid).' },
        disposition: {
          type: 'string',
          enum: ['quarantined', 'rejected'],
        },
        reasonCode: {
          type: 'string',
          enum: ['untrusted_sender'],
        },
      },
      required: ['messageId', 'disposition', 'reasonCode'],
    },
  },
];
