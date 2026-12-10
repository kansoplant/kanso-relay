/**
 * McpController — `POST /mcp`, MCP Streamable HTTP (docs/api/mcp.md §1–§2).
 *
 * Transport-level auth, before the SDK sees anything:
 * - every request (including `initialize`) needs a Bearer token;
 *   `AuthService.verifyToken` applies the same rules as REST
 *   (unknown -> 401, revoked/suspended -> 403);
 * - the same `RateLimiterService` as REST applies (60 req/min for
 *   scope=messaging, 120 req/min for scope=admin — ADR-0015);
 *   excess -> 429.
 * Auth/rate-limit failures are JSON-RPC error objects
 * (`code: -32000`, `data: { code: <Relay code> }`) with the matching
 * HTTP status (401/429) — see mcp.md §4.2. The SDK then owns the
 * JSON-RPC framing for everything else (initialize handshake,
 * tools/list, tools/call, ping, malformed requests).
 *
 * The server is stateless: one fresh SDK `Server` + one
 * `StreamableHTTPServerTransport` per request, both closed afterwards.
 * No session id, no SSE stream is kept between requests.
 */
import { Controller, Post, Req, Res } from '@nestjs/common';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import {
  ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE,
  RATE_LIMIT_REQUESTS_PER_MINUTE,
} from '@kanso-relay/shared';
import { AuthService } from '../auth/auth.service';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { RateLimiterService } from '../auth/rate-limiter.service';
import { extractBearerToken } from '../auth/token.util';
import {
  getClientIp,
  PreAuthRateLimiter,
} from '../common/pre-auth-rate-limiter.service';
import { toRelayError } from '../common/relay-error';
import { McpService } from './mcp.service';
import { TokenScope } from '../database/entities/agent-token.entity';

/** JSON-RPC request id from an already-parsed body, or null. */
function jsonRpcId(body: unknown): string | number | null {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const id = (body as { id?: unknown }).id;
    if (typeof id === 'string' || typeof id === 'number') {
      return id;
    }
  }
  return null;
}

@Controller('mcp')
export class McpController {
  constructor(
    private readonly auth: AuthService,
    private readonly rateLimiter: RateLimiterService,
    private readonly preAuth: PreAuthRateLimiter,
    private readonly mcp: McpService,
  ) {}

  @Post()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    const requestId = jsonRpcId(req.body);

    const token = extractBearerToken(
      req.headers.authorization as string | undefined,
    );
    if (!token) {
      this.sendTransportError(
        res,
        401,
        'Unauthorized: missing or malformed Authorization header (expected: Bearer kr_...)',
        'UNAUTHORIZED',
        requestId,
      );
      return;
    }

    let agent: AuthenticatedAgent;
    try {
      agent = await this.auth.verifyToken(token);
    } catch (err) {
      const mapped = toRelayError(err);
      this.sendTransportError(
        res,
        mapped.status,
        mapped.error.message,
        mapped.error.code,
        requestId,
      );
      return;
    }

    // The request authenticated: give its pre-auth budget back, so
    // only unauthenticated / failed-auth traffic consumes the
    // per-IP limit (finding 4.7d) — same refund as BearerAuthGuard.
    this.preAuth.refund(getClientIp(req));

    const capacity =
      agent.scope === TokenScope.Admin
        ? ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE
        : RATE_LIMIT_REQUESTS_PER_MINUTE;
    if (!this.rateLimiter.consume(agent.agentId, Date.now(), capacity)) {
      this.sendTransportError(
        res,
        429,
        `Rate limit exceeded: ${capacity} requests per minute (${agent.scope} scope)`,
        'RATE_LIMITED',
        requestId,
      );
      return;
    }

    const server = this.mcp.createServer(agent);
    // JSON response mode: POST /mcp answers with plain `application/json`
    // (one JSON-RPC response per request) instead of the SDK default SSE
    // stream. The client must still send `Accept` with both
    // `application/json` and `text/event-stream` (the SDK enforces it).
    // See ADR-0010.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      // The transport normally answers JSON-RPC errors itself; this is
      // only reached if it throws before responding.
      if (!res.headersSent) {
        this.sendTransportError(
          res,
          500,
          'Internal server error',
          'INTERNAL_ERROR',
          requestId,
        );
      }
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  }

  private sendTransportError(
    res: Response,
    httpStatus: number,
    message: string,
    relayCode: string,
    requestId: string | number | null,
  ): void {
    if (res.headersSent) {
      return;
    }
    // -32000: JSON-RPC "server error" (implementation-defined range);
    // the Relay code rides in `data` so clients can match on it.
    res.status(httpStatus).json({
      jsonrpc: '2.0',
      id: requestId,
      error: { code: -32000, message, data: { code: relayCode } },
    });
  }
}
