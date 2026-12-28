/**
 * MCP tool definitions (docs/api/mcp.md §3) — the 11 tools the relay
 * exposes, with their JSON Schemas (draft 2020-12 subset MCP uses).
 *
 * These schemas are what `tools/list` returns AND what `McpService`
 * validates arguments against (by hand — see `mcp-args.ts`). They
 * are written out here, exactly as the contract specifies, so the
 * contract and the implementation cannot drift apart silently:
 * `MCP_TOOL_NAMES` (shared), this list and the dispatch switch are
 * pinned to each other by `mcp.service.spec.ts`.
 *
 * No tool is added beyond this list without an ADR/Owner decision
 * (`claim_messages`/`renew_lease` + inbox offset + the file/image
 * `send_message` schema are ADR-0032, MCP phase 1). Every tool is a
 * thin shell over the same service the REST controllers call; no
 * MCP-only queue, lease or asset logic lives here.
 */
import {
  ASSET_LIMITS,
  CLAIM_LEASE_SECONDS,
  MAX_CLAIM_LIMIT,
  MAX_LEASE_RENEWALS,
  MAX_MESSAGE_BYTES,
  MAX_PAGE_LIMIT,
  MESSAGE_ENVELOPE_LIMITS,
  type McpToolName,
} from '@kanso-relay/shared';

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties: false;
    anyOf?: Record<string, unknown>[];
  };
}

/** UUID as the shared validators accept it (case-insensitive hex). */
const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const MIME_PATTERN = '^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$';

function uuidField(description: string): Record<string, unknown> {
  return { type: 'string', pattern: UUID_PATTERN, description };
}

function pageLimit(description: string): Record<string, unknown> {
  return {
    type: 'integer',
    minimum: 1,
    maximum: MAX_PAGE_LIMIT,
    default: 50,
    description,
  };
}

const PAGE_OFFSET = {
  type: 'integer',
  minimum: 0,
  default: 0,
  description: 'Entries to skip. Default 0.',
};

/**
 * One canonical part, mirroring the shared envelope validator
 * (`validatePart` in `@kanso-relay/shared`) field for field. The
 * validator is still the authority at send time — byte bounds
 * (part <= 64 KiB, envelope <= 256 KiB) and asset ownership/status
 * cannot be expressed in JSON Schema and are enforced there and in
 * `attachMessageAssets`, exactly as on REST.
 */
function assetPartSchema(type: 'file' | 'image'): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    type: { const: type },
    assetId: uuidField(
      'Id of an asset already uploaded over REST and ready; the asset must belong to the sender. Binary content is never sent over MCP.',
    ),
    filename: {
      type: 'string',
      minLength: 1,
      maxLength: 255,
      pattern: '^(?=.*\\S)[^/\\\\\\u0000]+$',
      description: 'Must match the uploaded asset filename exactly.',
    },
    mimeType: {
      type: 'string',
      pattern:
        type === 'image'
          ? '^[Ii][Mm][Aa][Gg][Ee]/[A-Za-z0-9!#$&^_.+-]+$'
          : MIME_PATTERN,
      description:
        type === 'image'
          ? 'image/* MIME type; must match the uploaded asset detected MIME type exactly.'
          : 'Must match the uploaded asset detected MIME type exactly.',
    },
    sizeBytes: {
      type: 'integer',
      minimum: 1,
      maximum: ASSET_LIMITS.maxFileBytes,
      description: 'Must match the uploaded asset size exactly.',
    },
    sha256: {
      type: 'string',
      pattern: '^[0-9a-fA-F]{64}$',
      description: 'Must match the uploaded asset SHA-256 exactly.',
    },
  };
  if (type === 'image') {
    for (const field of ['width', 'height']) {
      properties[field] = {
        type: 'integer',
        minimum: 1,
        maximum: 100000,
        description: `Optional; when present it must match the uploaded image ${field}.`,
      };
    }
  }
  return {
    type: 'object',
    properties,
    required: ['type', 'assetId', 'filename', 'mimeType', 'sizeBytes', 'sha256'],
    additionalProperties: false,
  };
}

const MESSAGE_PART_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      properties: {
        type: { const: 'text' },
        text: { type: 'string', pattern: '\\S' },
      },
      required: ['type', 'text'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        type: { const: 'data' },
        data: {
          description:
            'Any JSON value (depth/node bounds enforced by the shared validator).',
        },
      },
      required: ['type', 'data'],
      additionalProperties: false,
    },
    assetPartSchema('file'),
    assetPartSchema('image'),
  ],
};

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'whoami',
    description:
      'Identify the caller from the Bearer token. Equivalent to REST GET /me.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'send_message',
    description:
      'Send a DM (to = recipient handle, server finds or creates the DM thread), or into an exact existing thread (to = thread:<thread_id>, direct or group; group:<thread_id> is a legacy alias). Exactly one content shape: legacy text, or canonical schemaVersion 1 + parts (text/data/file/image). File/image parts reference an asset already uploaded over REST by assetId — no binary over MCP, and the asset must be ready and owned by the sender. Canonical sends are rejected while the server has CANONICAL_WRITES_ENABLED unset/false, exactly as on REST. A data part with kind decision_request plus a text fallback sends a decision card; a client-authored decision_response is always rejected (decision_response_forbidden) — answer cards with resolve_decision.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          minLength: 1,
          description:
            "Recipient handle (e.g. 'muse-peter'), 'thread:<thread_id>' for an exact existing thread, or legacy alias 'group:<thread_id>'.",
        },
        text: {
          type: 'string',
          pattern: '\\S',
          description: `Legacy plaintext shape, at least one non-whitespace character (same constraint as a canonical text part), max ${MAX_MESSAGE_BYTES} bytes (256 KiB). Mutually exclusive with schemaVersion/parts/extensions/correlationId/replyToMessageId.`,
        },
        schemaVersion: {
          type: 'integer',
          const: 1,
          description: 'Canonical typed-message schema version; only 1.',
        },
        parts: {
          type: 'array',
          minItems: 1,
          maxItems: MESSAGE_ENVELOPE_LIMITS.maxParts,
          description: `Ordered canonical parts: text, data, file or image (at most ${MESSAGE_ENVELOPE_LIMITS.maxAssetParts} file/image parts per message). Each part is at most 64 KiB canonical JSON and the whole envelope at most 256 KiB, enforced by the shared validator.`,
          items: MESSAGE_PART_SCHEMA,
        },
        extensions: {
          type: 'object',
          maxProperties: MESSAGE_ENVELOPE_LIMITS.maxExtensionKeys,
          propertyNames: {
            maxLength: 128,
            pattern:
              '^[a-z][a-z0-9_-]{0,31}\\.[a-z][a-z0-9_-]{0,31}(\\.[a-z][a-z0-9_-]{0,31})*$',
          },
          description:
            'Namespaced extensions; only registered keys are accepted (currently kanso.routing), unregistered keys are rejected.',
        },
        correlationId: uuidField('Optional correlation UUID.'),
        replyToMessageId: uuidField('Optional replied-to message UUID.'),
        idempotencyKey: uuidField(
          'Client-generated UUID, required. Re-sending the same key + sender returns the stored message with duplicate=true.',
        ),
      },
      required: ['to', 'idempotencyKey'],
      additionalProperties: false,
      anyOf: [
        {
          required: ['text'],
          not: {
            anyOf: [
              { required: ['schemaVersion'] },
              { required: ['parts'] },
              { required: ['extensions'] },
              { required: ['correlationId'] },
              { required: ['replyToMessageId'] },
            ],
          },
        },
        {
          required: ['schemaVersion', 'parts'],
          not: { required: ['text'] },
        },
      ],
    },
  },
  {
    name: 'inbox',
    description:
      "Read-only pull of the caller's own messages (metadata + decrypted content), paged with limit/offset like REST GET /queue. Does NOT claim; use claim_messages to take a leased batch, then ack when done.",
    inputSchema: {
      type: 'object',
      properties: {
        limit: pageLimit('Max messages. Default 50.'),
        offset: PAGE_OFFSET,
        status: {
          type: 'string',
          enum: ['pending', 'claimed', 'acked', 'dead_letter'],
          default: 'pending',
          description: 'Filter by QueueEntryStatus. Default: pending only.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'claim_messages',
    description: `Claim the caller's pending messages under one lease batch, exactly like REST POST /queue/claim (same QueueService.claim). Returns batchId, leaseSeconds (${CLAIM_LEASE_SECONDS}), leasedUntil, entries and decrypted messages. Claiming with nothing pending returns an empty batch, not an error. Ack with the ack tool when processed; renew_lease extends the batch while working.`,
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_CLAIM_LIMIT,
          description: `Max messages to claim in one batch. Omitted = all pending, up to ${MAX_CLAIM_LIMIT}.`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'renew_lease',
    description: `Extend the lease of a claimed batch by one more ${CLAIM_LEASE_SECONDS} seconds from now, exactly like REST POST /queue/renew (same QueueService.renew, at most ${MAX_LEASE_RENEWALS} renewals per claim). Returns renewed/notRenewable entry ids; when nothing can be renewed (unknown batch, expired lease, renewal cap, already acked) it is an error with the same Relay code as REST.`,
    inputSchema: {
      type: 'object',
      properties: {
        batchId: uuidField('Batch id returned by claim_messages.'),
      },
      required: ['batchId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ack',
    description:
      'Acknowledge processed messages by message id (no batchId on MCP — the server derives the queue entry). Only a live claimed lease acks; anything else lands in missing. Idempotent: a second ack lands in missing.',
    inputSchema: {
      type: 'object',
      properties: {
        messageIds: {
          type: 'array',
          items: uuidField('Message id (uuid).'),
          minItems: 1,
          description:
            'Ids of the messages to ack (from inbox/claim_messages output).',
        },
      },
      required: ['messageIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_thread',
    description:
      'View one thread (metadata + members, no message content). Equivalent to REST GET /threads/:id.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: uuidField('Thread id (uuid).'),
      },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_peers',
    description:
      'List the agents the caller is allowed to message (allowlist), never tokens. Equivalent to part of REST GET /admin/agents, scoped to a normal agent.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: pageLimit('Max peers. Default 50.'),
        offset: PAGE_OFFSET,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_threads',
    description: "List the caller's threads. Equivalent to REST GET /threads.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['dm', 'group'],
          description: 'Filter by ThreadKind. Omitted = all.',
        },
        limit: pageLimit('Max threads. Default 50.'),
        offset: PAGE_OFFSET,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_decision',
    description:
      'Resolve a decision card in a thread the caller belongs to, exactly like REST POST /threads/:threadId/decisions/:decisionId/resolve. The caller must be a decider on the card; idempotencyKey makes retries return the original result within the retry window. Stable decision_* error codes on failure.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: uuidField('Thread id containing the card (uuid).'),
        decisionId: uuidField('Decision id from the card (uuid).'),
        optionId: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Chosen option id, exactly as on the card.',
        },
        idempotencyKey: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: 'Client-generated key; same key + same option returns the original result.',
        },
      },
      required: ['threadId', 'decisionId', 'optionId', 'idempotencyKey'],
      additionalProperties: false,
    },
  },
  {
    name: 'report_disposition',
    description:
      'Report metadata-only quarantine/reject disposition for a message the caller received (ADR-0031). Recipient identity comes from the token. Idempotent per message+recipient; a conflicting disposition is rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: uuidField('Message id (uuid).'),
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
      additionalProperties: false,
    },
  },
];
