/**
 * QueueController — the caller's own mailbox (rest.md §5.7).
 *
 * Every operation is scoped to the authenticated agent's entries
 * (`recipient_agent_id = agent`); the service enforces that, so there
 * is no way to read, claim or ack another agent's queue here.
 * `GET /queue` defaults to `status = pending` and requeues expired
 * leases first (inside `QueueService.listEntries`).
 */
import {
  Body,
  Controller,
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
import { ForbiddenError, ValidationError } from '../common/errors';
import { normalizePagination } from '../common/pagination';
import { assertEnum } from '../common/validation';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { UUID_RE } from './queue.types';
import { QueueService } from './queue.service';
import { AckDto, ClaimDto, RenewDto } from './dto/queue.dto';

@Controller('queue')
@UseGuards(BearerAuthGuard, RejectViewerGuard)
export class QueueController {
  constructor(private readonly queue: QueueService) {}

  @Get()
  listQueue(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
  ) {
    if (
      typeof query.recipientHandle === 'string' &&
      query.recipientHandle !== agent.handle
    ) {
      // Reading someone else's mailbox by handle is forbidden (rest.md §5.7).
      throw new ForbiddenError('Cannot read another agent\'s queue');
    }
    const { limit, offset } = normalizePagination(query);
    const status =
      assertEnum(query.status, Object.values(QueueEntryStatus), 'status') ??
      QueueEntryStatus.Pending;
    return this.queue.listEntries(agent.agentId, { limit, offset, status });
  }

  /**
   * Handler-passive shadow observation (ADR-0041, AC-04):
   * own-recipient counts derived from the token, restricted to the
   * explicit sender allowlist in repeated `senderId` query values.
   * Recipient/tenant parameters are rejected, so cross-recipient
   * reads are impossible here. Unlike GET /queue it never requeues
   * expired leases. Auth bookkeeping is outside this handler.
   */
  @Get('shadow-summary')
  @Header('Cache-Control', 'no-store')
  shadowSummary(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query() query: Record<string, unknown>,
  ) {
    const keys = Object.keys(query);
    if (keys.some((k) => k !== 'senderId')) {
      throw new ValidationError(
        'GET /queue/shadow-summary accepts only senderId query parameters',
      );
    }
    const raw = query.senderId;
    const senderIds = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    if (
      senderIds.length < 1 ||
      senderIds.length > 16 ||
      senderIds.some((id) => typeof id !== 'string' || !UUID_RE.test(id)) ||
      new Set(senderIds.map((id) => String(id).toLowerCase())).size !==
        senderIds.length
    ) {
      throw new ValidationError(
        'GET /queue/shadow-summary requires 1-16 unique senderId UUIDs',
      );
    }
    return this.queue.shadowSummary(
      agent.agentId,
      agent.tenantId,
      senderIds as string[],
    );
  }

  @Post('claim')
  @HttpCode(200)
  claim(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Body() dto: ClaimDto,
  ) {
    return this.queue.claim(agent.agentId, dto.limit, dto.registrationId);
  }

  @Post('ack')
  @HttpCode(200)
  ack(@CurrentAgent() agent: AuthenticatedAgent, @Body() dto: AckDto) {
    return this.queue.ack(agent.agentId, dto.batchId, dto.entryIds);
  }

  @Post('renew')
  @HttpCode(200)
  renew(@CurrentAgent() agent: AuthenticatedAgent, @Body() dto: RenewDto) {
    return this.queue.renew(agent.agentId, dto.batchId);
  }

  @Post('requeue-expired')
  @HttpCode(200)
  requeueExpired(@CurrentAgent() agent: AuthenticatedAgent) {
    return this.queue.requeueExpired(agent.agentId);
  }
}
