import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { normalizePagination } from '../common/pagination';
import { assertEnum, assertUuid } from '../common/validation';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessageStatus } from '../database/entities/message.entity';
import { MessagingService } from '../messaging/messaging.service';
import { PolicyService } from '../policy/policy.service';
import { QueueService } from '../queue/queue.service';
import { AddAllowlistDto } from './dto/allowlist.dto';

/** Admin allowlist, queue and thread-metadata endpoints. */
@Controller('admin')
@UseGuards(BearerAuthGuard, AdminGuard)
export class AdminPolicyController {
  constructor(
    private readonly queue: QueueService,
    private readonly policy: PolicyService,
    private readonly messaging: MessagingService,
  ) {}

  @Get('allowlist')
  listAllowlist(@Query() query: Record<string, unknown>) {
    const senderAgentId =
      typeof query.senderAgentId === 'string'
        ? assertUuid(query.senderAgentId, 'senderAgentId')
        : undefined;
    return this.policy.listAllowlist(senderAgentId, {
      ...normalizePagination(query),
    });
  }

  @Post('allowlist')
  addAllowlist(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Body() dto: AddAllowlistDto,
  ) {
    return this.policy.addAllowlistEntry(
      dto.senderAgentId,
      dto.recipientAgentId,
      admin.handle,
      admin.agentId,
    );
  }

  @Delete('allowlist/:senderId/:recipientId')
  @HttpCode(200)
  removeAllowlist(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('senderId') senderId: string,
    @Param('recipientId') recipientId: string,
  ) {
    return this.policy.removeAllowlistEntry(
      assertUuid(senderId, 'senderId'),
      assertUuid(recipientId, 'recipientId'),
      admin.handle,
      admin.agentId,
    );
  }

  // ---- Queues (rest.md §5.7) -------------------------------------------

  @Get('queues')
  queueDepth() {
    return this.queue.queueDepth();
  }

  // ---- Threads (rest.md §5.5, M5 admin scope — ADR-0013) ---------------
  // Admin sees metadata of EVERY thread, no membership required
  // (Owner approval 2026-12-08 09:55). Metadata only — never content;
  // break-glass inspect (§5.8) is also metadata-only. Agent tokens on `/threads`
  // remain membership-scoped; nothing here widens them.

  @Get('threads')
  listAllThreads(@Query() query: Record<string, unknown>) {
    const { limit, offset } = normalizePagination(query);
    const kind = assertEnum(query.kind, Object.values(ThreadKind), 'kind');
    return this.messaging.listAllThreads({ limit, offset, kind });
  }

  @Get('threads/:id')
  getThreadAsAdmin(@Param('id') id: string) {
    return this.messaging.getThreadAsAdmin(assertUuid(id, 'id'));
  }

  @Get('threads/:id/messages')
  listThreadMessagesAsAdmin(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ) {
    const { limit, offset } = normalizePagination(query);
    const status = assertEnum(
      query.status,
      Object.values(MessageStatus),
      'status',
    );
    return this.messaging.listMessagesAsAdmin(assertUuid(id, 'id'), {
      limit,
      offset,
      status,
    });
  }

  @Get('queues/dead-letter')
  listDeadLetter(@Query() query: Record<string, unknown>) {
    return this.queue.listDeadLetter({ ...normalizePagination(query) });
  }

}
