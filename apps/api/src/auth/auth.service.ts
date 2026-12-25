/**
 * AuthService — Bearer token verification (rest.md §2, §5.2).
 *
 * Rules, in check order:
 * 1. Token not found (unknown hash)            -> 401 UNAUTHORIZED
 * 2. Token revoked (`revoked_at` set)          -> 403 FORBIDDEN
 * 3. Token expired (`expires_at` passed)       -> 401 UNAUTHORIZED
 * 4. Agent suspended (`agents.status`)         -> 403 FORBIDDEN
 * 5. Otherwise valid -> `last_used_at` is refreshed (at most once per
 *    5 minutes — finding 4.7e) and the authenticated agent identity
 *    is returned.
 *
 * Only the SHA-256 hash is ever compared against the database; the
 * plaintext token is never stored or logged. Identifiable failures
 * (revoked / expired / suspended) are written to the metadata-only audit
 * log as `auth.failed` — unknown-token probes are not audited (no
 * identity, high noise). Error messages never echo the token.
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AgentToken } from '../database/entities/agent-token.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AuditService } from '../audit/audit.service';
import { ForbiddenError, UnauthorizedError } from '../common/errors';
import { hashAgentToken } from './token.util';
import type { AuthenticatedAgent } from './authenticated-agent';
import { assertAgentTenant } from '../identity/identity-tenant';
import { viewerFallbackEnabled } from './viewer-fallback';

/**
 * `last_used_at` is refreshed at most once per window (finding 4.7e):
 * refreshing it on every request costs one write per request for a
 * value nobody reads more precisely than "recently used".
 */
const LAST_USED_AT_REFRESH_MS = 5 * 60 * 1000;

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(AgentToken)
    private readonly tokens: Repository<AgentToken>,
    @InjectRepository(ViewerToken)
    private readonly viewerTokens: Repository<ViewerToken>,
    private readonly audit: AuditService,
  ) {}

  /**
   * Verify a token plaintext. Returns the authenticated agent, or throws
   * `UnauthorizedError` (401) / `ForbiddenError` (403) per the rules above.
   */
  async verifyToken(plaintext: string): Promise<AuthenticatedAgent> {
    const tokenHash = hashAgentToken(plaintext);
    const token = await this.tokens.findOne({
      where: { tokenHash },
      relations: { agent: true },
    });
    if (!token) return this.verifyViewerToken(tokenHash);
    return this.verifyAgentToken(token);
  }

  private async verifyAgentToken(token: AgentToken): Promise<AuthenticatedAgent> {
    const agent: Agent = token.agent;

    if (token.revokedAt !== null) {
      await this.auditAuthFailure(agent, token.id, 'revoked');
      throw new ForbiddenError('Token has been revoked');
    }
    if (token.expiresAt !== null && token.expiresAt.getTime() <= Date.now()) {
      await this.auditAuthFailure(agent, token.id, 'expired');
      throw new UnauthorizedError('Token has expired');
    }
    if (agent.status === AgentStatus.Suspended) {
      await this.auditAuthFailure(agent, token.id, 'agent_suspended');
      throw new ForbiddenError('Agent is suspended');
    }

    await this.refreshLastUsedAt(token);
    return {
      agentId: agent.id,
      handle: agent.handle,
      displayName: agent.displayName,
      title: agent.title ?? null,
      scope: token.scope,
      status: agent.status,
      tokenId: token.id,
      tenantId: agent.tenantId,
    };
  }

  private async verifyViewerToken(tokenHash: string): Promise<AuthenticatedAgent> {
    const token = await this.viewerTokens.findOne({
      where: { tokenHash },
      relations: { agent: true },
    });
    if (!token) throw new UnauthorizedError('Invalid token');
    const agent = token.agent;
    // Cutover kill switch: disabled-but-recoverable — reject at the
    // next request without revoking token/grant (Slice 4 runbook).
    if (!viewerFallbackEnabled()) {
      await this.auditAuthFailure(agent, token.id, 'viewer_fallback_disabled');
      throw new ForbiddenError('Viewer fallback is disabled');
    }
    assertAgentTenant(agent.tenantId, token.tenantId);
    if (token.revokedAt !== null) {
      await this.auditAuthFailure(agent, token.id, 'viewer_revoked');
      throw new ForbiddenError('Viewer token has been revoked');
    }
    if (token.expiresAt !== null && token.expiresAt.getTime() <= Date.now()) {
      await this.auditAuthFailure(agent, token.id, 'viewer_expired');
      throw new UnauthorizedError('Viewer token has expired');
    }
    if (agent.status === AgentStatus.Suspended) {
      await this.auditAuthFailure(agent, token.id, 'agent_suspended');
      throw new ForbiddenError('Agent is suspended');
    }
    await this.refreshViewerLastUsedAt(token);
    return {
      agentId: agent.id,
      handle: agent.handle,
      displayName: agent.displayName,
      title: agent.title ?? null,
      scope: 'viewer',
      tenantId: token.tenantId,
      status: agent.status,
      tokenId: token.id,
    };
  }

  private async refreshViewerLastUsedAt(token: ViewerToken): Promise<void> {
    if (
      token.lastUsedAt !== null &&
      Date.now() - token.lastUsedAt.getTime() <= LAST_USED_AT_REFRESH_MS
    ) return;
    await this.viewerTokens.update(token.id, { lastUsedAt: new Date() });
  }

  /**
   * Refresh `last_used_at` only when it is null or older than
   * `LAST_USED_AT_REFRESH_MS` — otherwise every authenticated request
   * costs a database write for a "recently used" marker.
   */
  private async refreshLastUsedAt(token: AgentToken): Promise<void> {
    const lastUsedAt = token.lastUsedAt;
    if (
      lastUsedAt !== null &&
      Date.now() - lastUsedAt.getTime() <= LAST_USED_AT_REFRESH_MS
    ) {
      return;
    }
    await this.tokens.update(token.id, { lastUsedAt: new Date() });
  }

  private async auditAuthFailure(
    agent: Agent,
    tokenId: string,
    reason: string,
  ): Promise<void> {
    await this.audit.record({
      actor: agent.handle,
      actorAgentId: agent.id,
      action: 'auth.failed',
      targetType: 'token',
      targetId: tokenId,
      metadata: { reason },
      tenantId: agent.tenantId,
    });
  }
}
