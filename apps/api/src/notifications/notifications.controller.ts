import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { assertEnum } from '../common/validation';
import { NotificationsService } from './notifications.service';
@Controller('notifications') @UseGuards(BearerAuthGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}
  @Get() list(@CurrentAgent() user: AuthenticatedAgent, @Query() q: Record<string, unknown>) {
    const filter = assertEnum(q.filter, ['all', 'unread', 'monitor', 'system'] as const, 'filter') ?? 'all';
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100);
    const offset = Math.max(Number(q.offset ?? 0) || 0, 0);
    return this.notifications.list(user, filter, limit, offset);
  }
  @Post('read-all') readAll(@CurrentAgent() user: AuthenticatedAgent) { return this.notifications.markAllRead(user); }
  @Post(':id/read') read(@CurrentAgent() user: AuthenticatedAgent, @Param('id') id: string) {
    return this.notifications.markRead(user, decodeURIComponent(id));
  }
}
