/**
 * ThreadsController — REST thread endpoints (rest.md §5.5).
 *
 * No business logic here: validate input shape, call MessagingService,
 * return its result. Membership/allowlist/DM rules live in the service;
 * a non-member asking for a thread gets 404 (existence not leaked).
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { normalizePagination } from '../common/pagination';
import { assertEnum, assertUuid } from '../common/validation';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessagingService } from './messaging.service';
import {
  AddThreadMemberDto,
  CreateThreadDto,
} from './dto/messaging.dto';

@Controller('threads')
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class ThreadsController {
  constructor(private readonly messaging: MessagingService) {}

  @Post()
  createThread(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Body() dto: CreateThreadDto,
  ) {
    return this.messaging.createThread(
      agent.agentId,
      dto.kind,
      dto.memberHandles,
    );
  }

  @Get()
  listThreads(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
  ) {
    const { limit, offset } = normalizePagination(query);
    const kind = assertEnum(query.kind, Object.values(ThreadKind), 'kind');
    return this.messaging.listThreads(agent.agentId, {
      limit,
      offset,
      kind,
    });
  }

  @Get(':id')
  getThread(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
  ) {
    return this.messaging.getThread(agent.agentId, assertUuid(id, 'id'));
  }

  @Post(':id/members')
  addMember(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: AddThreadMemberDto,
  ) {
    return this.messaging.addMember(
      agent.agentId,
      assertUuid(id, 'id'),
      dto.agentHandle,
    );
  }

  @Delete(':id/members/:agentId')
  removeMember(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Param('agentId') memberAgentId: string,
  ) {
    return this.messaging.removeMember(
      agent.agentId,
      assertUuid(id, 'id'),
      assertUuid(memberAgentId, 'agentId'),
    );
  }
}
