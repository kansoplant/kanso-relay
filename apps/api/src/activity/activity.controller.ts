import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { assertUuid } from '../common/validation';
import { ActivityService } from './activity.service';

/** GET /threads/:id/activity — recorded Relay events only, no content. */
@Controller('threads')
@UseGuards(BearerAuthGuard)
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Get(':id/activity')
  list(
    @CurrentAgent() user: AuthenticatedAgent,
    @Param('id') id: string,
    @Query() q: Record<string, unknown>,
  ) {
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100);
    const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
    return this.activity.list(user, assertUuid(id, 'id'), limit, offset);
  }
}
