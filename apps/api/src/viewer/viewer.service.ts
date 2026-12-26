import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  IsNull,
  MoreThan,
  QueryFailedError,
  Repository,
} from 'typeorm';
import type {
  CreateViewerThreadGrantRequest,
  RevokeViewerThreadGrantRequest,
  ViewerConversationDto,
  ViewerMode,
  ViewerThreadGrantDto,
} from '@kanso-relay/shared';
import { AuditService } from '../audit/audit.service';
import { ViewerAssetsAccess } from '../assets/viewer-assets-access.service';
import { DuplicateError, NotFoundError, ValidationError } from '../common/errors';
import { normalizePagination } from '../common/pagination';
import { ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { MessagingService } from '../messaging/messaging.service';
import { ViewerContentReader } from '../messaging/viewer-content-reader';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';

type AdminActor = Pick<AuthenticatedAgent, 'agentId' | 'handle' | 'tenantId'>;
type GrantInput = CreateViewerThreadGrantRequest;
type RevokeInput = RevokeViewerThreadGrantRequest;

@Injectable()
export class ViewerService {
  constructor(
    @InjectRepository(ViewerThreadGrant)
    private readonly grants: Repository<ViewerThreadGrant>,
    @InjectRepository(ViewerToken)
    private readonly viewerTokens: Repository<ViewerToken>,
    @InjectRepository(ThreadMember)
    private readonly members: Repository<ThreadMember>,
    private readonly messaging: MessagingService,
    private readonly content: ViewerContentReader,
    private readonly assets: ViewerAssetsAccess,
    private readonly audit: AuditService,
  ) {}

  listParticipantThreads(viewer: AuthenticatedAgent, query: Record<string, unknown>) {
    // Participant projection: friendly display names included (M8.6 PR2).
    return this.messaging.listThreads(viewer.agentId, {
      ...normalizePagination(query),
      kind: parseThreadKind(query.kind),
    }, { includeDisplayNames: true });
  }

  async listMonitorThreads(viewer: AuthenticatedAgent, query: Record<string, unknown>) {
    const { limit, offset } = normalizePagination(query);
    const kind = parseThreadKind(query.kind);
    const now = new Date();
    const qb = this.grants.createQueryBuilder('viewerGrant')
      .innerJoinAndSelect('viewerGrant.thread', 'thread')
      .where('viewerGrant.viewer_token_id = :tokenId', { tokenId: viewer.tokenId })
      .andWhere('viewerGrant.tenant_id = :tenantId', { tenantId: viewer.tenantId })
      .andWhere('thread.tenant_id = :tenantId', { tenantId: viewer.tenantId })
      .andWhere('viewerGrant.revoked_at IS NULL')
      .andWhere('(viewerGrant.expires_at IS NULL OR viewerGrant.expires_at > :now)', { now })
      .andWhere(`NOT EXISTS (
        SELECT 1 FROM thread_members member
        WHERE member.thread_id = thread.id AND member.agent_id = :agentId
      )`, { agentId: viewer.agentId });
    if (kind) qb.andWhere('thread.kind = :kind', { kind });
    const total = await qb.getCount();
    const rows = await qb
      .addSelect(`COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = thread.id), thread.updated_at)`, 'latest_activity')
      .orderBy('latest_activity', 'DESC')
      .addOrderBy('thread.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    // Rows are this token's active grants only, so the granted-viewer
    // projection (with display names) is authorised per thread.
    const data = await Promise.all(rows.map((grant) =>
      this.messaging.getGrantedThread(grant.threadId),
    ));
    return { data, total, limit, offset };
  }

  async getConversation(
    viewer: AuthenticatedAgent,
    mode: ViewerMode,
    threadId: string,
    query: Record<string, unknown>,
  ): Promise<ViewerConversationDto> {
    let thread;
    if (mode === 'messages') {
      thread = await this.messaging.getThread(viewer.agentId, threadId, { includeDisplayNames: true });
    } else {
      const member = await this.members.findOne({ where: { threadId, agentId: viewer.agentId } });
      const grant = await this.activeGrant(viewer.tokenId, threadId, viewer.tenantId);
      if (member || !grant) throw new NotFoundError('Thread not found');
      thread = await this.messaging.getGrantedThread(threadId);
    }
    await this.audit.record({
      actor: viewer.handle,
      actorAgentId: viewer.agentId,
      action: mode === 'monitor' ? 'viewer.thread.monitor_read' : 'viewer.thread.read',
      targetType: 'thread',
      targetId: threadId,
      metadata: { viewerTokenId: viewer.tokenId, mode },
      tenantId: viewer.tenantId,
    });
    return {
      thread,
      mode,
      messages: await this.content.readThread(
        threadId, normalizePagination(query),
        { includeDispositions: mode === 'monitor' }),
    };
  }

  async grantThread(
    tokenId: string,
    input: GrantInput,
    actor: AdminActor,
  ): Promise<ViewerThreadGrantDto> {
    const token = await this.viewerTokens.findOne({ where: { id: tokenId, tenantId: actor.tenantId } });
    if (!token || token.revokedAt || (token.expiresAt && token.expiresAt <= new Date())) {
      throw new NotFoundError('Active viewer token not found');
    }
    await this.messaging.getThreadAsAdmin(input.threadId, actor.tenantId);
    const reason = validateReason(input.reason);
    const expiresAt = parseExpiry(input.expiresAt);
    const previous = await this.grants.findOne({ where: { viewerTokenId: tokenId, threadId: input.threadId, tenantId: actor.tenantId, revokedAt: IsNull() } });
    if (previous && previous.expiresAt && previous.expiresAt <= new Date()) {
      previous.revokedAt = previous.expiresAt;
      await this.grants.save(previous);
    }
    let saved: ViewerThreadGrant;
    try {
      saved = await this.grants.save(this.grants.create({
        viewerTokenId: tokenId,
        threadId: input.threadId,
        grantedByAgentId: actor.agentId,
        tenantId: token.tenantId,
        reason,
        expiresAt,
        revokedAt: null,
      }));
    } catch (error) {
      if (error instanceof QueryFailedError && (
        (error as QueryFailedError & { driverError?: { code?: string } }).driverError?.code === '23505' ||
        (error as QueryFailedError & { code?: string }).code === '23505'
      )) {
        throw new DuplicateError('An active viewer grant already exists', { threadId: input.threadId });
      }
      throw error;
    }
    try {
      await this.audit.record({
        actor: actor.handle, actorAgentId: actor.agentId,
        action: 'viewer.thread.grant', targetType: 'thread', targetId: input.threadId,
        metadata: { viewerTokenId: tokenId, reason, expiresAt: expiresAt?.toISOString() ?? null },
        tenantId: token.tenantId,
      });
    } catch (error) {
      saved.revokedAt = new Date();
      await this.grants.save(saved).catch(() => undefined);
      throw error;
    }
    return toGrantDto(saved);
  }

  async listGrants(tokenId: string, tenantId: string): Promise<ViewerThreadGrantDto[]> {
    const token = await this.viewerTokens.findOne({ where: { id: tokenId, tenantId } });
    if (!token) throw new NotFoundError('Viewer token not found');
    return (await this.grants.find({
      where: { viewerTokenId: tokenId, tenantId },
      order: { createdAt: 'DESC' },
    })).map(toGrantDto);
  }

  async revokeGrant(
    tokenId: string,
    threadId: string,
    input: RevokeInput,
    actor: AdminActor,
  ): Promise<ViewerThreadGrantDto> {
    const grant = await this.grants.findOne({
      where: { viewerTokenId: tokenId, threadId, tenantId: actor.tenantId, revokedAt: IsNull() },
    });
    if (!grant) throw new NotFoundError('Active viewer grant not found');
    const reason = validateReason(input.reason);
    grant.revokedAt = new Date();
    const saved = await this.grants.save(grant);
    await this.audit.record({
      actor: actor.handle, actorAgentId: actor.agentId,
      action: 'viewer.thread.revoke', targetType: 'thread', targetId: threadId,
      metadata: { viewerTokenId: tokenId, reason },
      tenantId: grant.tenantId,
    });
    return toGrantDto(saved);
  }

  async downloadAsset(viewer: AuthenticatedAgent, assetId: string) {
    const threadIds = await this.assets.linkedThreadIds(assetId);
    for (const threadId of threadIds) {
      const member = await this.members.findOne({ where: { threadId, agentId: viewer.agentId } });
      if (member || await this.activeGrant(viewer.tokenId, threadId, viewer.tenantId)) {
        await this.audit.record({
          actor: viewer.handle,
          actorAgentId: viewer.agentId,
          action: 'viewer.asset.download',
          targetType: 'asset',
          targetId: assetId,
          metadata: { viewerTokenId: viewer.tokenId, threadId },
          tenantId: viewer.tenantId,
        });
        return this.assets.download(assetId, threadId);
      }
    }
    throw new NotFoundError('Asset not found');
  }

  private activeGrant(tokenId: string, threadId: string, tenantId: string) {
    return this.grants.findOne({
      where: [
        { viewerTokenId: tokenId, threadId, tenantId, revokedAt: IsNull(), expiresAt: IsNull() },
        { viewerTokenId: tokenId, threadId, tenantId, revokedAt: IsNull(), expiresAt: MoreThan(new Date()) },
      ],
    });
  }
}

function toGrantDto(grant: ViewerThreadGrant): ViewerThreadGrantDto {
  return {
    id: grant.id,
    viewerTokenId: grant.viewerTokenId,
    threadId: grant.threadId,
    grantedByAgentId: grant.grantedByAgentId,
    reason: grant.reason,
    expiresAt: grant.expiresAt?.toISOString() ?? null,
    revokedAt: grant.revokedAt?.toISOString() ?? null,
    createdAt: grant.createdAt.toISOString(),
  };
}

function parseThreadKind(value: unknown): ThreadKind | undefined {
  if (value === undefined) return undefined;
  if (value === ThreadKind.Direct || value === ThreadKind.Group) return value;
  throw new ValidationError('kind must be dm or group', { field: 'kind' });
}

function parseExpiry(value?: string): Date | null {
  if (value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
    throw new ValidationError('expiresAt must be a future ISO 8601 date', { field: 'expiresAt' });
  }
  return date;
}

function validateReason(value: string): string {
  const reason = value?.trim();
  if (!reason || reason.length < 8 || reason.length > 500) {
    throw new ValidationError('reason must contain 8..500 characters', { field: 'reason' });
  }
  return reason;
}
