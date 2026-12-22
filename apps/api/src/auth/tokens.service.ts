/**
 * TokensService — issue / list / rotate / revoke agent tokens
 * (rest.md §5.4). Owned by the Auth module (ARCHITECTURE.md §2.1:
 * the `auth` module owns the `tokens` table).
 *
 * Security rules:
 * - Token plaintext exists ONLY in the issue/rotate response, exactly
 *   once. The list endpoint returns metadata + `tokenPrefix` only —
 *   never the hash, never the plaintext.
 * - Only the SHA-256 hash is stored.
 * - Revocation is immediate and per-token; rotating revokes the old
 *   token (`revokedAt` + `rotatedAt` set at rotation time).
 * - Revoke is idempotent: revoking an already-revoked token returns
 *   200 with the current state. Rotating an already-revoked token is a
 *   409 DUPLICATE_REQUEST (there is nothing left to rotate).
 * - Every mutation writes a metadata-only audit row (`token.issue`,
 *   `token.rotate`, `token.revoke`).
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, type EntityManager } from 'typeorm';
import { Agent } from '../database/entities/agent.entity';
import {
  AgentToken,
  TokenScope,
} from '../database/entities/agent-token.entity';
import { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError, ValidationError } from '../common/errors';
import {
  normalizePagination,
  paginate,
  type PaginatedResult,
} from '../common/pagination';
import {
  agentTokenPrefix,
  generateAgentToken,
  hashAgentToken,
} from './token.util';

export interface AgentTokenDto {
  id: string;
  agentId: string;
  tokenPrefix: string;
  scope: TokenScope;
  revokedAt: string | null;
  rotatedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** The only response that ever carries a token plaintext — save it now. */
export interface IssuedToken {
  token: string;
  tokenId: string;
  agentId: string;
  tokenPrefix: string;
  scope: TokenScope;
  expiresAt: string | null;
}

export interface RotatedToken extends IssuedToken {
  rotatedTokenId: string;
}

export interface IssueTokenInput {
  tenantId: string;
  scope?: TokenScope;
  /** ISO 8601 expiry. Omitted = never expires. Must be in the future. */
  expiresAt?: string;
  /** Acting admin (handle) for the audit row. */
  actor: string;
  actorAgentId?: string | null;
}

export function toAgentTokenDto(token: AgentToken): AgentTokenDto {
  return {
    id: token.id,
    agentId: token.agentId,
    tokenPrefix: token.tokenPrefix,
    scope: token.scope,
    revokedAt: token.revokedAt?.toISOString() ?? null,
    rotatedAt: token.rotatedAt?.toISOString() ?? null,
    expiresAt: token.expiresAt?.toISOString() ?? null,
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    createdAt: token.createdAt.toISOString(),
  };
}

@Injectable()
export class TokensService {
  constructor(
    @InjectRepository(AgentToken)
    private readonly tokens: Repository<AgentToken>,
    @InjectRepository(Agent)
    private readonly agents: Repository<Agent>,
    private readonly audit: AuditService,
  ) {}

  /** Issue a token for an agent. Plaintext is returned exactly once. */
  async issueToken(agentId: string, input: IssueTokenInput): Promise<IssuedToken> {
    const agent = await this.agents.findOne({ where: { id: agentId, tenantId: input.tenantId } });
    if (!agent) {
      throw new NotFoundError('Agent not found', { agentId });
    }
    const scope = input.scope ?? TokenScope.Messaging;
    if (scope !== TokenScope.Messaging && scope !== TokenScope.Admin) {
      throw new ValidationError('Invalid scope: must be messaging or admin', {
        field: 'scope',
      });
    }
    let expiresAt: Date | null = null;
    if (input.expiresAt !== undefined) {
      expiresAt = new Date(input.expiresAt);
      if (Number.isNaN(expiresAt.getTime())) {
        throw new ValidationError('Invalid expiresAt: must be an ISO 8601 date', {
          field: 'expiresAt',
        });
      }
      if (expiresAt.getTime() <= Date.now()) {
        throw new ValidationError('Invalid expiresAt: must be in the future', {
          field: 'expiresAt',
        });
      }
    }

    const plaintext = generateAgentToken();
    const row = this.tokens.create({
      tenantId: agent.tenantId,
      agentId: agent.id,
      tokenHash: hashAgentToken(plaintext),
      tokenPrefix: agentTokenPrefix(plaintext),
      scope,
      expiresAt,
    });
    const saved = await this.tokens.save(row);
    await this.audit.record({
      actor: input.actor,
      actorAgentId: input.actorAgentId ?? null,
      action: 'token.issue',
      targetType: 'token',
      targetId: saved.id,
      metadata: { agentId: agent.id, agentHandle: agent.handle, scope },
      tenantId: agent.tenantId,
    });
    return {
      token: plaintext,
      tokenId: saved.id,
      agentId: agent.id,
      tokenPrefix: saved.tokenPrefix,
      scope,
      expiresAt: saved.expiresAt?.toISOString() ?? null,
    };
  }

  /** List an agent's tokens — metadata + prefix only, never hash/plaintext. */
  async listTokens(
    agentId: string,
    query: { limit?: unknown; offset?: unknown; tenantId: string },
  ): Promise<PaginatedResult<AgentTokenDto>> {
    const agent = await this.agents.findOne({ where: { id: agentId, tenantId: query.tenantId } });
    if (!agent) {
      throw new NotFoundError('Agent not found', { agentId });
    }
    const { limit, offset } = normalizePagination(query);
    const [rows, total] = await this.tokens.findAndCount({
      where: { agentId: agent.id, tenantId: agent.tenantId },
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
    return paginate(rows.map(toAgentTokenDto), total, { limit, offset });
  }

  /**
   * Rotate a token: create a new one, revoke the old one
   * (`revokedAt` + `rotatedAt` = now). The new plaintext is returned
   * exactly once, as in `issueToken`.
   */
  async rotateToken(
    tokenId: string,
    actor: string,
    actorAgentId: string | null | undefined,
    tenantId: string,
  ): Promise<RotatedToken> {
    const old = await this.tokens.findOne({
      where: { id: tokenId, tenantId },
      relations: { agent: true },
    });
    if (!old) {
      throw new NotFoundError('Token not found', { tokenId });
    }
    if (old.revokedAt !== null) {
      throw new DuplicateError('Token already revoked', { tokenId });
    }

    const plaintext = generateAgentToken();
    const now = new Date();
    const created = await this.tokens.manager.transaction(async (manager) => {
      const next = manager.create(AgentToken, {
        tenantId: old.tenantId,
        agentId: old.agentId,
        tokenHash: hashAgentToken(plaintext),
        tokenPrefix: agentTokenPrefix(plaintext),
        scope: old.scope,
        expiresAt: old.expiresAt,
      });
      const saved = await manager.save(next);
      await manager.update(AgentToken, old.id, {
        rotatedAt: now,
        revokedAt: now,
      });
      return saved;
    });
    await this.audit.record({
      actor,
      actorAgentId: actorAgentId ?? null,
      action: 'token.rotate',
      targetType: 'token',
      targetId: created.id,
      metadata: {
        rotatedTokenId: old.id,
        agentId: old.agentId,
        agentHandle: old.agent.handle,
        scope: old.scope,
      },
      tenantId: old.tenantId,
    });
    return {
      token: plaintext,
      tokenId: created.id,
      agentId: old.agentId,
      tokenPrefix: created.tokenPrefix,
      scope: old.scope,
      expiresAt: created.expiresAt?.toISOString() ?? null,
      rotatedTokenId: old.id,
    };
  }

  /**
   * Revoke a token immediately. Idempotent: revoking an already-revoked
   * token returns 200 with the current state and writes no new audit row.
   */
  async revokeToken(
    tokenId: string,
    actor: string,
    actorAgentId: string | null | undefined,
    tenantId: string,
  ): Promise<AgentTokenDto> {
    const token = await this.tokens.findOne({ where: { id: tokenId, tenantId } });
    if (!token) {
      throw new NotFoundError('Token not found', { tokenId });
    }
    if (token.revokedAt !== null) {
      return toAgentTokenDto(token);
    }
    token.revokedAt = new Date();
    const saved = await this.tokens.save(token);
    await this.audit.record({
      actor,
      actorAgentId: actorAgentId ?? null,
      action: 'token.revoke',
      targetType: 'token',
      targetId: saved.id,
      metadata: { agentId: saved.agentId, scope: saved.scope },
      tenantId: saved.tenantId,
    });
    return toAgentTokenDto(saved);
  }

  /**
   * Transaction-scoped writes for Settings S2 (identity module):
   * the caller owns the transaction, row locks and the
   * audit-first row; token writes stay with the table owner
   * (ARCHITECTURE.md §4, no cross-module writes). Plaintext
   * never reaches these methods — hash + prefix only.
   */
  async insertTokenTx(
    manager: EntityManager,
    input: {
      id: string; tenantId: string; agentId: string;
      tokenHash: string; tokenPrefix: string;
      scope: TokenScope; expiresAt: Date | null;
    },
  ): Promise<AgentToken> {
    const tokens = manager.getRepository(AgentToken);
    return tokens.save(tokens.create({ ...input }));
  }

  async markTokenRotatedTx(
    manager: EntityManager, tokenId: string, at: Date,
  ): Promise<void> {
    await manager.getRepository(AgentToken)
      .update(tokenId, { rotatedAt: at, revokedAt: at });
  }

  async revokeTokenTx(
    manager: EntityManager, token: AgentToken, at: Date,
  ): Promise<AgentToken> {
    token.revokedAt = at;
    return manager.getRepository(AgentToken).save(token);
  }
}
