import { Body, Controller, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { OwnerGuard } from '../auth/viewer.guard';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ViewerTokensService } from '../auth/viewer-tokens.service';
import { assertUuid } from '../common/validation';
import { ViewerService } from './viewer.service';

@Controller('admin/viewer-tokens')
@UseGuards(BearerAuthGuard, OwnerGuard)
export class ViewerAdminController {
  constructor(
    private readonly tokens: ViewerTokensService,
    private readonly viewer: ViewerService,
  ) {}

  @Post(':agentId')
  issue(@CurrentAgent() owner: AuthenticatedAgent, @Param('agentId') id: string, @Body() body: { expiresAt?: string }) {
    return this.tokens.issue(assertUuid(id, 'agentId'), body.expiresAt, owner);
  }

  @Get(':agentId')
  list(@CurrentAgent() owner: AuthenticatedAgent, @Param('agentId') id: string) { return this.tokens.list(assertUuid(id, 'agentId'), owner.tenantId); }

  @Post(':tokenId/revoke')
  @HttpCode(200)
  revoke(@CurrentAgent() owner: AuthenticatedAgent, @Param('tokenId') id: string) {
    return this.tokens.revoke(assertUuid(id, 'tokenId'), owner);
  }

  @Get(':tokenId/grants')
  grants(@CurrentAgent() owner: AuthenticatedAgent, @Param('tokenId') id: string) { return this.viewer.listGrants(assertUuid(id, 'tokenId'), owner.tenantId); }

  @Post(':tokenId/grants')
  grant(@CurrentAgent() owner: AuthenticatedAgent, @Param('tokenId') id: string, @Body() body: { threadId: string; reason: string; expiresAt?: string }) {
    return this.viewer.grantThread(assertUuid(id, 'tokenId'), { ...body, threadId: assertUuid(body.threadId, 'threadId') }, owner);
  }

  @Patch(':tokenId/grants/:threadId/revoke')
  revokeGrant(@CurrentAgent() owner: AuthenticatedAgent, @Param('tokenId') id: string, @Param('threadId') threadId: string, @Body() body: { reason: string }) {
    return this.viewer.revokeGrant(assertUuid(id, 'tokenId'), assertUuid(threadId, 'threadId'), body, owner);
  }
}
