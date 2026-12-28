/**
 * Human Messages/Monitor reads (M9 Slice 4): the cookie-session
 * counterpart of ViewerService (kv_ Bearer). Same content reader
 * and asset access, different principal and authority:
 *
 * - Tenant binding: every query filters on the principal's active
 *   organization; cross-tenant threads/assets are a
 *   non-disclosing 404, exactly like missing ones.
 * - Monitor: an active per-thread human grant, or — Owner only —
 *   the agent–agent default (every agent–agent thread in the
 *   tenant; spec §3). Human-participant threads are never opened
 *   by the Owner default: once the principal model lands
 *   (Slice 5/6) this query must exclude threads with human
 *   members, which cannot exist yet (thread_members is agent-only,
 *   so every current thread is agent–agent). Every Monitor open
 *   is audited before content is read; audit failure denies.
 * - Messages: threads the human is a member of (ADR-0033) —
 *   no authority invented from grants or role. Monitor role may
 *   not open Messages at all (403).
 * - Read-only here: sending lives in HumanChatController.
 */
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  ActivityEvent,
  ActivityPage,
  ViewerConversationDto,
  ViewerMode,
} from '@kanso-relay/shared';
import { ActivityService } from '../activity/activity.service';
import { AuditService } from '../audit/audit.service';
import { ViewerAssetsAccess } from '../assets/viewer-assets-access.service';
import { AssetsService } from '../assets/assets.service';
import { NotFoundError, ValidationError } from '../common/errors';
import { normalizePagination } from '../common/pagination';
import { HumanThreadGrant } from '../database/entities/human-thread-grant.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import type { HumanPrincipal } from '../identity/human-principal';
import { InviteError } from '../identity/invite.types';
import { MessagingService } from '../messaging/messaging.service';
import { ViewerContentReader } from '../messaging/viewer-content-reader';

import { HumanViewerAccess } from './human-viewer-access';

@Injectable()
export class HumanViewerService {
  constructor(
    @InjectRepository(Thread)
    private readonly threads: Repository<Thread>,
    @InjectRepository(HumanThreadGrant)
    private readonly grants: Repository<HumanThreadGrant>,
    private readonly messaging: MessagingService,
    private readonly content: ViewerContentReader,
    private readonly assets: ViewerAssetsAccess,
    private readonly audit: AuditService,
    private readonly activity: ActivityService,
    @Optional() private readonly assetsService?: AssetsService,
  ) {
    this.access = new HumanViewerAccess(threads, grants, messaging);
  }

  private readonly access: HumanViewerAccess;

  listMessagesThreads(
    principal: HumanPrincipal,
    query: Record<string, unknown>,
  ) {
    if (principal.role === 'monitor') {
      throw new InviteError(
        HttpStatus.FORBIDDEN,
        'messages_forbidden',
        'Monitor role cannot open Messages',
      );
    }
    const kind = parseThreadKind(query.kind);
    return this.messaging.listHumanThreads(
      principal,
      { ...normalizePagination(query), kind },
    );
  }

  async listMonitorThreads(
    principal: HumanPrincipal,
    query: Record<string, unknown>,
  ) {
    const { limit, offset } = normalizePagination(query);
    const kind = parseThreadKind(query.kind);
    const qb = this.threads
      .createQueryBuilder('thread')
      .where('thread.tenant_id = :tenantId', {
        tenantId: principal.organizationId,
      });
    if (principal.role === 'owner') {
      // Owner default is agent-agent only (ADR-0024 q.4): a thread
      // with any human participant needs membership or a grant.
      qb.andWhere(
        `NOT EXISTS (
          SELECT 1 FROM thread_members human_member
           WHERE human_member.thread_id = thread.id
             AND human_member.principal_kind = 'human'
        )`,
      );
    } else {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM human_thread_grants grant_row
           WHERE grant_row.thread_id = thread.id
             AND grant_row.organization_id = :tenantId
             AND grant_row.user_id = :userId
             AND grant_row.revoked_at IS NULL
             AND (grant_row.expires_at IS NULL
                  OR grant_row.expires_at > :now)
        )`,
        { userId: principal.userId, now: new Date() },
      );
    }
    if (kind) qb.andWhere('thread.kind = :kind', { kind });
    const total = await qb.getCount();
    const rows = await qb
      .addSelect(
        `COALESCE((SELECT MAX(m.created_at) FROM messages m
                    WHERE m.thread_id = thread.id), thread.updated_at)`,
        'latest_activity',
      )
      .orderBy('latest_activity', 'DESC')
      .addOrderBy('thread.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const data = await Promise.all(
      rows.map((thread) => this.messaging.getGrantedThread(thread.id)),
    );
    return { data, total, limit, offset };
  }

  async getConversation(
    principal: HumanPrincipal,
    mode: ViewerMode,
    threadId: string,
    query: Record<string, unknown>,
  ): Promise<ViewerConversationDto> {
    // Decision viewer for can_resolve; access is authorised below.
    const viewer = { kind: 'human' as const, id: principal.userId, tenantId: principal.organizationId, displayName: principal.displayName };
    if (mode === 'messages') {
      if (principal.role === 'monitor') {
        throw new InviteError(
          HttpStatus.FORBIDDEN,
          'messages_forbidden',
          'Monitor role cannot open Messages',
        );
      }
      const thread = await this.access.participantThread(principal, threadId);
      return {
        thread,
        mode,
        // Participant read: no dispositions (Monitor-only metadata).
        messages: await this.content.readThread(
          threadId, normalizePagination(query),
          { viewer }),
      };
    }
    const found = await this.access.monitorAccess(principal, threadId);
    if (!found) throw new NotFoundError('Thread not found');
    const { access } = found;
    const thread = await this.messaging.getGrantedThread(threadId);
    // Audit before content: if the audit write fails, no content
    // is read (Owner default opens are always audited, spec §3).
    await this.audit.record({
      actor: `human:${principal.userId}`,
      action: 'human.thread.monitor_read',
      targetType: 'thread',
      targetId: threadId,
      metadata: { mode, role: principal.role, access },
      tenantId: principal.organizationId,
    });
    return {
      thread,
      mode,
      // Monitor mode only reaches here (Messages returns above),
      // after monitorAccess + audit: dispositions may project.
      messages: await this.content.readThread(
        threadId, normalizePagination(query),
        { includeDispositions: true, viewer }),
    };
  }

  /**
   * Activity tab (UI parity Phase 1): same authority as opening
   * the conversation, audit before any metadata projection, and
   * human grant lifecycle only — never viewer-token grants.
   * Grant-limited humans see only their own grant lifecycle;
   * Owner-default sees the per-thread/per-org human grant
   * projection. No user/token/session fields are selected or
   * returned; grant events carry a system actor.
   */
  async getActivity(
    principal: HumanPrincipal,
    mode: ViewerMode,
    threadId: string,
    query: Record<string, unknown>,
  ): Promise<ActivityPage> {
    const { limit, offset } = parseActivityQuery(query);
    if (mode === 'messages') {
      if (principal.role === 'monitor') {
        throw new InviteError(
          HttpStatus.FORBIDDEN,
          'messages_forbidden',
          'Monitor role cannot open Messages',
        );
      }
      const dto = await this.access.participantThread(principal, threadId);
      const row = await this.threads.findOne({
        where: { id: threadId, tenantId: principal.organizationId },
        select: { id: true, tenantId: true, createdByAgentId: true, createdByPrincipalKind: true, createdByHumanUserId: true, createdAt: true },
      });
      if (!row) throw new NotFoundError('Thread not found');
      void dto;
      return this.activity.project(
        row, principal.organizationId, [], limit, offset, false);
    }
    const found = await this.access.monitorAccess(principal, threadId);
    if (!found) throw new NotFoundError('Thread not found');
    const { access, thread } = found;
    // Audit before projection: audit failure denies, and no
    // activity metadata query runs before this write succeeds.
    await this.audit.record({
      actor: `human:${principal.userId}`,
      action: 'human.thread.activity_read',
      targetType: 'thread',
      targetId: threadId,
      metadata: { mode, role: principal.role, access },
      tenantId: principal.organizationId,
    });
    const now = new Date();
    const rows = await this.grants.find({
      where: {
        organizationId: principal.organizationId,
        threadId,
        ...(access === 'grant' ? { userId: principal.userId } : {}),
      },
      // Stable unique tie-breaker BEFORE the cap: >200 rows sharing
      // the cutoff timestamp must select the same subset every call,
      // or pages repeat/omit grant events (Codex PR #53 P2).
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 200,
      select: {
        id: true, expiresAt: true, revokedAt: true, createdAt: true,
      },
    });
    const grantEvents: ActivityEvent[] = [];
    for (const g of rows) {
      const base = {
        actorId: 'system', actorName: 'Relay', threadId, objectId: g.id,
      };
      grantEvents.push({
        ...base, eventType: 'grant.issued',
        occurredAt: g.createdAt.toISOString(),
      });
      if (g.revokedAt) {
        grantEvents.push({
          ...base, eventType: 'grant.revoked',
          occurredAt: g.revokedAt.toISOString(),
        });
      } else if (g.expiresAt && g.expiresAt <= now) {
        grantEvents.push({
          ...base, eventType: 'grant.expired',
          occurredAt: g.expiresAt.toISOString(),
        });
      }
    }
    return this.activity.project(
      thread, principal.organizationId, grantEvents, limit, offset, true);
  }

  async downloadAsset(principal: HumanPrincipal, assetId: string) {
    if (principal.role !== 'monitor' && this.assetsService) {
      try {
        const result = await this.assetsService.downloadHumanStream(principal, assetId);
        try {
          await this.audit.record({
            actor: `human:${principal.userId}`,
            action: 'human.asset.download',
            targetType: 'asset',
            targetId: assetId,
            metadata: { role: principal.role, access: 'participant' },
            tenantId: principal.organizationId,
          });
        } catch (err) {
          result.stream.destroy();
          throw err;
        }
        return result;
      } catch (err) {
        if (!(err instanceof NotFoundError) &&
            (err as { status?: number }).status !== 404) throw err;
        // Not a participant asset: fall through to Monitor authority.
      }
    }
    const threadIds = await this.assets.linkedThreadIds(assetId);
    for (const threadId of threadIds) {
      const found = await this.access.monitorAccess(principal, threadId);
      if (!found) continue;
      const { access } = found;
      await this.audit.record({
        actor: `human:${principal.userId}`,
        action: 'human.asset.download',
        targetType: 'asset',
        targetId: assetId,
        metadata: { threadId, role: principal.role, access },
        tenantId: principal.organizationId,
      });
      return this.assets.download(assetId, threadId);
    }
    throw new NotFoundError('Asset not found');
  }

}

function parseThreadKind(value: unknown): ThreadKind | undefined {
  if (value === undefined) return undefined;
  if (value === ThreadKind.Direct || value === ThreadKind.Group) return value;
  throw new ValidationError('kind must be dm or group', { field: 'kind' });
}

/**
 * Strict query shape for the human Activity route (Phase 0
 * validation contract): only limit/offset, each a single
 * string/number value. Repeated/array/object values and
 * non-numeric/fractional/negative numbers are 422 via
 * normalizePagination; missing/empty defaults and clamps
 * (limit 0 -> 1, limit > 100 -> 100) come from the same helper.
 * No new 400, no global helper change.
 */
function parseActivityQuery(query: Record<string, unknown>) {
  for (const [key, value] of Object.entries(query)) {
    if (key !== 'limit' && key !== 'offset') {
      throw new ValidationError(`Unknown query parameter: ${key}`, {
        field: key,
      });
    }
    if (value !== undefined
      && typeof value !== 'string' && typeof value !== 'number') {
      throw new ValidationError(
        `Invalid ${key}: must be a single value`, { field: key });
    }
  }
  return normalizePagination(query);
}
