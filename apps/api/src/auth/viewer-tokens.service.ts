import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { Agent } from '../database/entities/agent.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { NotFoundError, ValidationError } from '../common/errors';
import {
  generateViewerToken,
  hashAgentToken,
  viewerTokenPrefix,
} from './token.util';

export interface ViewerTokenDto {
  id: string;
  agentId: string;
  handle: string;
  tokenPrefix: string;
  revokedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssuedViewerToken extends ViewerTokenDto {
  token: string;
}

export function toViewerTokenDto(token: ViewerToken): ViewerTokenDto {
  return {
    id: token.id,
    agentId: token.agentId,
    handle: token.agent?.handle ?? 'unknown',
    tokenPrefix: token.tokenPrefix,
    revokedAt: token.revokedAt?.toISOString() ?? null,
    expiresAt: token.expiresAt?.toISOString() ?? null,
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    createdAt: token.createdAt.toISOString(),
  };
}

@Injectable()
export class ViewerTokensService {
  constructor(
    @InjectRepository(ViewerToken)
    private readonly tokens: Repository<ViewerToken>,
    @InjectRepository(Agent)
    private readonly agents: Repository<Agent>,
    private readonly audit: AuditService,
  ) {}

  async issue(
    agentId: string,
    expiresAtInput: string | undefined,
    actor: { handle: string; agentId: string; tenantId: string },
  ): Promise<IssuedViewerToken> {
    const agent = await this.agents.findOne({ where: { id: agentId, tenantId: actor.tenantId } });
    if (!agent) throw new NotFoundError('Agent not found', { agentId });
    if (agent.status !== 'active') {
      throw new ValidationError('Viewer token requires an active agent', { agentId });
    }
    const expiresAt = parseExpiry(expiresAtInput);
    const plaintext = generateViewerToken();
    const saved = await this.tokens.save(this.tokens.create({
      tenantId: agent.tenantId,
      agentId,
      tokenHash: hashAgentToken(plaintext),
      tokenPrefix: viewerTokenPrefix(plaintext),
      revokedAt: null,
      expiresAt,
      lastUsedAt: null,
    }));
    try {
      await this.audit.record({
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'viewer.token.issue',
        targetType: 'viewer_token',
        targetId: saved.id,
        metadata: { viewerAgentId: agentId, viewerHandle: agent.handle, expiresAt: expiresAt?.toISOString() ?? null },
        tenantId: agent.tenantId,
      });
    } catch (error) {
      saved.revokedAt = new Date();
      await this.tokens.save(saved).catch(() => undefined);
      throw error;
    }
    return { ...toViewerTokenDto({ ...saved, agent }), token: plaintext };
  }

  async list(agentId: string, tenantId: string): Promise<ViewerTokenDto[]> {
    const agent = await this.agents.findOne({ where: { id: agentId, tenantId } });
    if (!agent) throw new NotFoundError('Agent not found', { agentId });
    const rows = await this.tokens.find({
      where: { agentId, tenantId },
      relations: { agent: true },
      order: { createdAt: 'DESC' },
    });
    return rows.map(toViewerTokenDto);
  }

  async revoke(
    tokenId: string,
    actor: { handle: string; agentId: string; tenantId: string },
  ): Promise<ViewerTokenDto> {
    const token = await this.tokens.findOne({
      where: { id: tokenId, tenantId: actor.tenantId },
      relations: { agent: true },
    });
    if (!token) throw new NotFoundError('Viewer token not found', { tokenId });
    if (token.revokedAt) return toViewerTokenDto(token);
    token.revokedAt = new Date();
    const saved = await this.tokens.save(token);
    await this.audit.record({
      actor: actor.handle,
      actorAgentId: actor.agentId,
      action: 'viewer.token.revoke',
      targetType: 'viewer_token',
      targetId: token.id,
      metadata: { viewerAgentId: token.agentId },
      tenantId: token.tenantId,
    });
    return toViewerTokenDto(saved);
  }
}

function parseExpiry(value?: string): Date | null {
  if (value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
    throw new ValidationError('expiresAt must be a future ISO 8601 date', { field: 'expiresAt' });
  }
  return date;
}
