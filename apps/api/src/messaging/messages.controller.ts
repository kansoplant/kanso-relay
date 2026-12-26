/**
 * MessagesController — REST message endpoints (rest.md §5.6).
 *
 * - `POST /threads/:threadId/messages` returns 201 for a new message
 *   and 200 with `duplicate: true` for a repeated `idempotencyKey`.
 * - List/get return metadata only (`MessageDto`) — never content.
 *   Decrypted content is available only through claim/inbox (§5.7).
 *   Break-glass inspect (§5.8) returns redacted metadata only and
 *   never decrypts or returns content.
 */
import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { normalizePagination } from '../common/pagination';
import { assertEnum, assertUuid } from '../common/validation';
import { MessageStatus } from '../database/entities/message.entity';
import { MessagingService } from './messaging.service';
import { SendMessageDto } from './dto/messaging.dto';

@Controller()
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class MessagesController {
  constructor(private readonly messaging: MessagingService) {}

  @Post('threads/:threadId/messages')
  async sendMessage(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('threadId') threadId: string,
    @Body() dto: SendMessageDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.messaging.sendMessageInput(
      agent.agentId,
      assertUuid(threadId, 'threadId'),
      dto,
    );
    // New send -> 201; idempotent replay -> 200 (rest.md §5.6).
    res.status(result.duplicate ? 200 : 201);
    return result;
  }

  @Get('threads/:threadId/messages')
  listMessages(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('threadId') threadId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const { limit, offset } = normalizePagination(query);
    const status = assertEnum(
      query.status,
      Object.values(MessageStatus),
      'status',
    );
    return this.messaging.listMessages(
      agent.agentId,
      assertUuid(threadId, 'threadId'),
      { limit, offset, status },
    );
  }

  @Post('messages/:id/disposition')
  reportDisposition(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: { disposition?: string; reasonCode?: string },
  ) {
    return this.messaging.reportDisposition(
      agent.agentId,
      assertUuid(id, 'id'),
      dto?.disposition ?? '',
      dto?.reasonCode ?? '',
    );
  }

  @Get('messages/:id')
  getMessage(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('id') id: string,
  ) {
    return this.messaging.getMessage(agent.agentId, assertUuid(id, 'id'));
  }
}
