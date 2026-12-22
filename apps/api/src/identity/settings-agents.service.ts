/**
 * Settings S2 service: Owner-only policy, rate limit, input
 * parsing and token generation for `/identity/settings/*`.
 * Authority is layered: HumanSessionGuard (cookie session,
 * dual-credential rejection, CSRF, privileged gate = verified
 * TOTP + fresh 5-minute step-up proof) → this service (Owner
 * role + 120/min tenant+user rate limit) → store (membership
 * re-read inside the transaction, tenant scoping, audit-first).
 * Token plaintext is generated here, returned once after the
 * store commits, and never logged or audited.
 */
import { Injectable } from '@nestjs/common';
import { NotFoundError } from '../common/errors';
import { normalizePagination, paginate } from '../common/pagination';
import {
  agentTokenPrefix, generateAgentToken, hashAgentToken,
} from '../auth/token.util';
import type { HumanPrincipal } from './human-principal';
import type { IdentityClock } from './identity.types';
import { systemClock } from './identity.types';
import { InviteRateLimiter } from './invite-http';
import {
  parseCreateAgent, parseEmptyBody, toSettingsAgentDto,
  toSettingsTokenDto, type SettingsIssuedTokenDto,
} from './settings-agents.dto';
import {
  settingsAgentsForbidden,
  type SettingsAgentActor, type SettingsAgentsStore,
} from './settings-agents-store';

/** Plan v0.4 §5: 120 Settings admin requests/minute per tenant+user. */
export const SETTINGS_RATE_LIMIT = 120;
export const SETTINGS_RATE_WINDOW_MS = 60_000;

@Injectable()
export class SettingsAgentsService {
  private readonly limiter: InviteRateLimiter;

  constructor(
    private readonly store: SettingsAgentsStore,
    private readonly clock: IdentityClock = systemClock,
    limiter?: InviteRateLimiter,
  ) {
    this.limiter = limiter ?? new InviteRateLimiter(clock);
  }

  /** Owner check first (lower roles learn nothing), then rate limit. */
  private actor(principal: HumanPrincipal): SettingsAgentActor {
    if (principal.role !== 'owner') throw settingsAgentsForbidden();
    this.limiter.check(
      `settings:${principal.organizationId}:${principal.userId}`,
      SETTINGS_RATE_LIMIT, SETTINGS_RATE_WINDOW_MS,
    );
    return {
      organizationId: principal.organizationId, userId: principal.userId,
    };
  }

  async listAgents(
    principal: HumanPrincipal, query: Record<string, unknown>,
  ) {
    const actor = this.actor(principal);
    const page = normalizePagination(query);
    const { rows, total } = await this.store.listAgents(actor, page);
    return paginate(rows.map(toSettingsAgentDto), total, page);
  }

  async getAgent(principal: HumanPrincipal, agentId: string) {
    const actor = this.actor(principal);
    const agent = await this.store.getAgent(actor, agentId);
    if (!agent) throw new NotFoundError('Agent not found', { agentId });
    return toSettingsAgentDto(agent);
  }

  async createAgent(principal: HumanPrincipal, body: unknown) {
    const actor = this.actor(principal);
    const input = parseCreateAgent(body);
    return toSettingsAgentDto(await this.store.createAgent(actor, input));
  }

  async suspendAgent(
    principal: HumanPrincipal, agentId: string, body: unknown,
  ) {
    return this.setStatus(principal, agentId, body, 'suspended');
  }

  async reactivateAgent(
    principal: HumanPrincipal, agentId: string, body: unknown,
  ) {
    return this.setStatus(principal, agentId, body, 'active');
  }

  private async setStatus(
    principal: HumanPrincipal, agentId: string, body: unknown,
    status: 'active' | 'suspended',
  ) {
    const actor = this.actor(principal);
    parseEmptyBody(body);
    const agent = await this.store.setAgentStatus(actor, agentId, status);
    if (!agent) throw new NotFoundError('Agent not found', { agentId });
    return toSettingsAgentDto(agent);
  }

  async listTokens(
    principal: HumanPrincipal, agentId: string,
    query: Record<string, unknown>,
  ) {
    const actor = this.actor(principal);
    const page = normalizePagination(query);
    const result = await this.store.listTokens(actor, agentId, page);
    if (!result) throw new NotFoundError('Agent not found', { agentId });
    const now = new Date(this.clock.now());
    return paginate(
      result.rows.map((row) => toSettingsTokenDto(row, now)),
      result.total, page,
    );
  }

  async issueToken(
    principal: HumanPrincipal, agentId: string, body: unknown,
  ): Promise<SettingsIssuedTokenDto> {
    const actor = this.actor(principal);
    parseEmptyBody(body);
    const plaintext = generateAgentToken();
    const created = await this.store.issueToken(actor, agentId, {
      tokenHash: hashAgentToken(plaintext),
      tokenPrefix: agentTokenPrefix(plaintext),
    });
    if (!created) throw new NotFoundError('Agent not found', { agentId });
    return {
      token: plaintext, tokenId: created.id, agentId: created.agentId,
      tokenPrefix: created.tokenPrefix, scope: created.scope,
      expiresAt: created.expiresAt?.toISOString() ?? null,
    };
  }

  async rotateToken(
    principal: HumanPrincipal, tokenId: string, body: unknown,
  ): Promise<SettingsIssuedTokenDto & { rotatedTokenId: string }> {
    const actor = this.actor(principal);
    parseEmptyBody(body);
    const plaintext = generateAgentToken();
    const result = await this.store.rotateToken(actor, tokenId, {
      tokenHash: hashAgentToken(plaintext),
      tokenPrefix: agentTokenPrefix(plaintext),
    });
    if (!result) throw new NotFoundError('Token not found', { tokenId });
    const { created } = result;
    return {
      token: plaintext, tokenId: created.id, agentId: created.agentId,
      tokenPrefix: created.tokenPrefix, scope: created.scope,
      expiresAt: created.expiresAt?.toISOString() ?? null,
      rotatedTokenId: result.rotatedId,
    };
  }

  async revokeToken(
    principal: HumanPrincipal, tokenId: string, body: unknown,
  ) {
    const actor = this.actor(principal);
    parseEmptyBody(body);
    const token = await this.store.revokeToken(actor, tokenId);
    if (!token) throw new NotFoundError('Token not found', { tokenId });
    return toSettingsTokenDto(token, new Date(this.clock.now()));
  }
}
