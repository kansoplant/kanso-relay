import { Body, Controller, Get, Patch, Query, UseGuards } from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ForbiddenError, ValidationError } from '../common/errors';
import { ProfileSearchService } from './profile-search.service';
@Controller() @UseGuards(BearerAuthGuard)
export class ProfileSearchController {
  constructor(private readonly svc: ProfileSearchService) {}
  @Get('profile/preferences') getPrefs(@CurrentAgent() user: AuthenticatedAgent) { return this.svc.getPreferences(user); }
  @Patch('profile/preferences') updatePrefs(@CurrentAgent() user: AuthenticatedAgent, @Body() body: Record<string, unknown>) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('Invalid preferences');
    return this.svc.updatePreferences(user, body);
  }
  @Get('presence') presence(@CurrentAgent() user: AuthenticatedAgent) {
    if (user.scope === 'viewer') throw new ForbiddenError('Presence is not available to Monitor-only viewers');
    return this.svc.presence(user.tenantId);
  }
  @Get('search') search(@CurrentAgent() user: AuthenticatedAgent, @Query() q: Record<string, unknown>) {
    if (typeof q.q !== 'string' || q.q.length > 100) throw new ValidationError('Invalid q');
    const limit = q.limit === undefined ? 50 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ValidationError('Invalid limit');
    return this.svc.search(user, q.q, limit);
  }
}
