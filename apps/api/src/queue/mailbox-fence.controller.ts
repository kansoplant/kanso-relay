/**
 * MailboxFenceController — the caller's own recipient mailbox
 * fence (ADR-0044, rest.md §5.7). Recipient and tenant come only
 * from the authenticated token; any other query/body field is
 * rejected, so fencing or reading another agent's mailbox is not
 * expressible here. Same guards as QueueController.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ValidationError } from '../common/errors';
import { QueueService } from './queue.service';

function exactBody(
  body: unknown,
  fields: string[],
  route: string,
): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError(`${route} requires a JSON object body`);
  }
  const keys = Object.keys(body);
  if (
    keys.length !== fields.length ||
    keys.some((k) => !fields.includes(k))
  ) {
    throw new ValidationError(
      `${route} accepts exactly: ${fields.join(', ')}`,
    );
  }
  return body as Record<string, unknown>;
}

function noQuery(query: Record<string, unknown>, route: string): void {
  if (Object.keys(query).length > 0) {
    throw new ValidationError(`${route} accepts no query parameters`);
  }
}

@Controller('queue')
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class MailboxFenceController {
  constructor(private readonly queue: QueueService) {}

  @Post('mailbox-fence')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  acquire(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    noQuery(query, 'POST /queue/mailbox-fence');
    const dto = exactBody(
      body,
      ['allowedSenderAgentId', 'allowedIdempotencyKey', 'ttlSeconds'],
      'POST /queue/mailbox-fence',
    );
    return this.queue.acquireMailboxFence(agent.agentId, agent.tenantId, {
      allowedSenderAgentId: dto.allowedSenderAgentId as string,
      allowedIdempotencyKey: dto.allowedIdempotencyKey as string,
      ttlSeconds: dto.ttlSeconds as number,
    });
  }

  @Get('mailbox-fence')
  @Header('Cache-Control', 'no-store')
  status(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
  ) {
    noQuery(query, 'GET /queue/mailbox-fence');
    return this.queue.mailboxFenceStatus(agent.agentId, agent.tenantId);
  }

  @Delete('mailbox-fence')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  release(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
  ) {
    noQuery(query, 'DELETE /queue/mailbox-fence');
    const dto = exactBody(body, ['epoch'], 'DELETE /queue/mailbox-fence');
    return this.queue.releaseMailboxFence(
      agent.agentId,
      agent.tenantId,
      dto.epoch as number,
    );
  }
}
