/**
 * Human thread authority (ADR-0024/0033): participant membership for
 * Messages, grant/Owner-default for Monitor. Owner default covers
 * agent-agent threads only; a human-participant thread needs
 * membership (Messages) or an explicit grant (Monitor), Owner
 * included. Every denial is the same non-disclosing 404/null.
 */
import { IsNull, MoreThan, Repository } from 'typeorm';
import { NotFoundError } from '../common/errors';
import { HumanThreadGrant } from '../database/entities/human-thread-grant.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import type { HumanPrincipal } from '../identity/human-principal';
import type { MessagingService } from '../messaging/messaging.service';

export type MonitorAccess = 'owner-default' | 'grant';

export class HumanViewerAccess {
  constructor(
    private readonly threads: Repository<Thread>,
    private readonly grants: Repository<HumanThreadGrant>,
    private readonly messaging: MessagingService,
  ) {}

  /** Participant thread DTO; non-members get a non-disclosing 404. */
  async participantThread(principal: HumanPrincipal, threadId: string) {
    const thread = await this.threads.findOne({
      where: { id: threadId, tenantId: principal.organizationId },
      select: { id: true },
    });
    if (!thread) throw new NotFoundError('Thread not found');
    const member = await this.threads.manager
      .getRepository(ThreadMember)
      .findOne({
        where: { threadId, principalKind: 'human', humanUserId: principal.userId },
      });
    if (!member) throw new NotFoundError('Thread not found');
    return this.messaging.getGrantedThread(threadId);
  }

  async monitorAccess(
    principal: HumanPrincipal,
    threadId: string,
  ): Promise<{ access: MonitorAccess; thread: Thread } | null> {
    const thread = await this.threads.findOne({
      where: { id: threadId, tenantId: principal.organizationId },
      select: {
        id: true, tenantId: true, createdByAgentId: true,
        createdByPrincipalKind: true, createdByHumanUserId: true, createdAt: true,
      },
    });
    if (!thread) return null;
    if (principal.role === 'owner') {
      const humanMembers = await this.threads.manager
        .getRepository(ThreadMember)
        .count({ where: { threadId, principalKind: 'human' } });
      if (humanMembers === 0) return { access: 'owner-default', thread };
    }
    const grant = await this.grants.findOne({
      where: [
        {
          organizationId: principal.organizationId,
          userId: principal.userId,
          threadId,
          revokedAt: IsNull(),
          expiresAt: IsNull(),
        },
        {
          organizationId: principal.organizationId,
          userId: principal.userId,
          threadId,
          revokedAt: IsNull(),
          expiresAt: MoreThan(new Date()),
        },
      ],
    });
    return grant ? { access: 'grant', thread } : null;
  }
}
