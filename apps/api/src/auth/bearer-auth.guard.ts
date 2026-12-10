/**
 * BearerAuthGuard — authenticates `Authorization: Bearer kr_...` on every
 * protected endpoint (REST and, via the shared services, MCP).
 *
 * Flow: extract Bearer token -> `AuthService.verifyToken` (hash lookup,
 * revoked/expired/suspended checks, `lastUsedAt` update) -> refund the
 * pre-auth per-IP budget (finding 4.7d: only failed-auth traffic
 * consumes it) -> attach the authenticated agent to `request.user` ->
 * rate-limit the agent (60 req/min for scope=messaging, 120 req/min
 * for scope=admin — ADR-0015; excess -> 429 RATE_LIMITED).
 *
 * Missing/malformed header -> 401 UNAUTHORIZED. The token itself is never
 * logged or echoed in an error.
 */
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import {
  ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE,
  RATE_LIMIT_REQUESTS_PER_MINUTE,
} from '@kanso-relay/shared';
import { TokenScope } from '../database/entities/agent-token.entity';
import { UnauthorizedError, RateLimitedError } from '../common/errors';
import {
  getClientIp,
  PreAuthRateLimiter,
} from '../common/pre-auth-rate-limiter.service';
import { AuthService } from './auth.service';
import { RateLimiterService } from './rate-limiter.service';
import { extractBearerToken } from './token.util';
import type { RequestWithAgent } from './authenticated-agent';

@Injectable()
export class BearerAuthGuard implements CanActivate {
  constructor(
    private readonly auth: AuthService,
    private readonly rateLimiter: RateLimiterService,
    private readonly preAuth: PreAuthRateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAgent>();
    const token = extractBearerToken(request.headers?.authorization as string | undefined);
    if (!token) {
      throw new UnauthorizedError(
        'Missing or malformed Authorization header (expected: Bearer kr_...)',
      );
    }
    const agent = await this.auth.verifyToken(token);
    // The request authenticated: give its pre-auth budget back, so
    // only unauthenticated / failed-auth traffic consumes the
    // per-IP limit (finding 4.7d). The per-agent bucket below is the
    // control for authenticated overuse.
    this.preAuth.refund(getClientIp(request));
    request.user = agent;
    const capacity =
      agent.scope === TokenScope.Admin
        ? ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE
        : RATE_LIMIT_REQUESTS_PER_MINUTE;
    if (!this.rateLimiter.consume(agent.agentId, Date.now(), capacity)) {
      throw new RateLimitedError(
        `Rate limit exceeded: ${capacity} requests per minute (${agent.scope} scope)`,
        { agentId: agent.agentId },
      );
    }
    return true;
  }
}
