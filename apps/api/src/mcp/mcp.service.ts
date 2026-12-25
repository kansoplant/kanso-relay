/**
 * McpService — the 7 MCP tools (docs/api/mcp.md §3) on top of the
 * official MCP TypeScript SDK's low-level `Server` + Streamable HTTP
 * transport (see ADR-0010 for why the low-level API is used instead of
 * `McpServer`: the high-level API needs zod shapes, and zod is not a
 * declared dependency of this package).
 *
 * Design:
 * - `createServer(agent)` builds a fresh, stateless `Server` per HTTP
 *   request, bound to the already-authenticated agent. No session, no
 *   cookie: every request carries its own Bearer token (mcp.md §2).
 * - `dispatch(agent, toolName, args)` is transport-independent and
 *   unit-testable: it validates arguments by hand against the schemas
 *   in `tools.ts` and calls the same services the REST controllers
 *   call, so REST and MCP share semantics exactly.
 * - Business errors are returned as `isError: true` with a text block
 *   containing the Relay error JSON (`{code, message, details?}` —
 *   same codes as rest.md §3). They are NOT JSON-RPC errors: a tool
 *   that runs and fails is a 200 with `isError`. Only protocol
 *   failures are JSON-RPC errors (unknown tool -> -32601
 *   `Method not found`, handled by the SDK for unknown methods).
 * - Admin tokens (`scope = admin`) may use `whoami` only; the other
 *   six tools are agent tools (mcp.md §2) and return FORBIDDEN.
 */
import { Injectable } from '@nestjs/common';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpToolName, SendMessageInput } from '@kanso-relay/shared';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ForbiddenError, ValidationError } from '../common/errors';
import { toRelayError } from '../common/relay-error';
import { isUuid } from '../common/validation';
import { TokenScope } from '../database/entities/agent-token.entity';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessagingService } from '../messaging/messaging.service';
import { PolicyService } from '../policy/policy.service';
import { QueueService } from '../queue/queue.service';
import { MCP_TOOLS } from './tools';

function okResult(payload: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function errorResult(code: string, message: string, details?: Record<string, unknown>): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          code,
          message,
          ...(details !== undefined ? { details } : {}),
        }),
      },
    ],
    isError: true,
  };
}

function requireString(
  args: Record<string, unknown>,
  field: string,
): string {
  const value = args[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(`Invalid ${field}: must be a non-empty string`, {
      field,
    });
  }
  return value;
}

function requireUuid(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (!isUuid(value)) {
    throw new ValidationError(`Invalid ${field}: must be a UUID`, { field });
  }
  return value;
}

function optionalInt(
  args: Record<string, unknown>,
  field: string,
  fallback: number,
): number {
  const value = args[field];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ValidationError(`Invalid ${field}: must be an integer`, {
      field,
    });
  }
  return value;
}

function requireStringArray(
  args: Record<string, unknown>,
  field: string,
): string[] {
  const value = args[field];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string')
  ) {
    throw new ValidationError(
      `Invalid ${field}: must be a non-empty array of strings`,
      { field },
    );
  }
  return value as string[];
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(
      `Invalid ${field}: must be one of ${allowed.join(', ')}`,
      { field },
    );
  }
  return value as T;
}

@Injectable()
export class McpService {
  constructor(
    private readonly messaging: MessagingService,
    private readonly queue: QueueService,
    private readonly policy: PolicyService,
  ) {}

  /**
   * Build a per-request MCP server for one authenticated agent.
   * The caller (McpController) connects it to a stateless
   * `StreamableHTTPServerTransport` and closes both after the request.
   */
  createServer(agent: AuthenticatedAgent): Server {
    const server = new Server(
      { name: 'kanso-relay', version: process.env.APP_VERSION ?? '0.1.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: MCP_TOOLS,
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      return this.dispatch(agent, request.params.name, args);
    });
    return server;
  }

  /**
   * Run one tool call. Transport-independent: returns a
   * `CallToolResult` (success, or `isError` with a Relay error code).
   * Unknown tools throw `McpError` (-32601) so the SDK answers with a
   * JSON-RPC error, per mcp.md §4.
   */
  async dispatch(
    agent: AuthenticatedAgent,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    try {
      if (
        agent.scope === TokenScope.Admin &&
        toolName !== 'whoami'
      ) {
        throw new ForbiddenError(
          'Admin tokens cannot use messaging tools; use the REST admin endpoints',
        );
      }
      switch (toolName as McpToolName) {
        case 'whoami': {
          return okResult({
            agentId: agent.agentId,
            handle: agent.handle,
            displayName: agent.displayName,
            title: agent.title ?? null,
            scope: agent.scope,
            status: agent.status,
          });
        }
        case 'send_message': {
          const to = requireString(args, 'to');
          const idempotencyKey = requireUuid(args, 'idempotencyKey');
          // Forward every remaining field so the shared validator
          // rejects unknown/mixed shapes exactly as REST does.
          const input = { ...args };
          delete input.to;
          return okResult(
            await this.messaging.sendToRecipientInput(agent.agentId, to, {
              ...input,
              idempotencyKey,
            } as SendMessageInput),
          );
        }
        case 'inbox': {
          const limit = optionalInt(args, 'limit', 50);
          const status =
            optionalEnum(args, 'status', Object.values(QueueEntryStatus)) ??
            QueueEntryStatus.Pending;
          return okResult(
            await this.queue.inbox(agent.agentId, {
              limit,
              offset: 0,
              status,
            }),
          );
        }
        case 'ack': {
          const messageIds = requireStringArray(args, 'messageIds');
          for (const id of messageIds) {
            if (!isUuid(id)) {
              throw new ValidationError(
                'Invalid messageIds: every id must be a UUID',
                { field: 'messageIds' },
              );
            }
          }
          return okResult(
            await this.queue.ackByMessageIds(agent.agentId, messageIds),
          );
        }
        case 'get_thread': {
          const threadId = requireUuid(args, 'threadId');
          return okResult(
            await this.messaging.getThread(agent.agentId, threadId),
          );
        }
        case 'list_peers': {
          const limit = optionalInt(args, 'limit', 50);
          const offset = optionalInt(args, 'offset', 0);
          return okResult(
            await this.policy.listAllowedRecipients(agent.agentId, {
              limit,
              offset,
            }),
          );
        }
        case 'list_threads': {
          const kind = optionalEnum(
            args,
            'kind',
            Object.values(ThreadKind),
          );
          const limit = optionalInt(args, 'limit', 50);
          const offset = optionalInt(args, 'offset', 0);
          return okResult(
            await this.messaging.listThreads(agent.agentId, {
              limit,
              offset,
              kind,
            }),
          );
        }
        case 'report_disposition': {
          return okResult(
            await this.messaging.reportDisposition(
              agent.agentId,
              requireUuid(args, 'messageId'),
              requireString(args, 'disposition'),
              requireString(args, 'reasonCode'),
            ),
          );
        }
        default: {
          const shown =
            typeof toolName === 'string' && toolName.length <= 64
              ? `: ${toolName}`
              : '';
          throw new McpError(
            ErrorCode.MethodNotFound,
            `Method not found${shown}`,
          );
        }
      }
    } catch (err) {
      // Protocol errors (unknown tool) propagate as JSON-RPC errors.
      if (err instanceof McpError) {
        throw err;
      }
      const mapped = toRelayError(err);
      return errorResult(
        mapped.error.code,
        mapped.error.message,
        mapped.error.details,
      );
    }
  }
}
