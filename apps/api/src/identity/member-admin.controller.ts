/**
 * Slice 3 member/grant administration endpoints. Cookie-session
 * authenticated; mutations require a trusted Origin. Controllers
 * only route — authority/state live in MemberAdminService + store.
 */
import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post, Query, Req,
  UseGuards,
} from '@nestjs/common';
import { assertUuid } from '../common/validation';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import type { IdentityRequest } from './identity.middleware';
import { assertCsrfOrigin } from './invite-http';
import { InviteError } from './invite.types';
import { MemberAdminService } from './member-admin.service';
import { HumanSessionGuard } from './human-session.guard';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';

function userId(value: string): string {
  // Provider user ids are opaque text, bounded like session ids.
  if (!value || value.length > 128) {
    throw new InviteError(HttpStatus.UNPROCESSABLE_ENTITY,
      'validation_error', 'userId is invalid', { field: 'userId' });
  }
  return value;
}

@Controller('identity')
export class MemberAdminController {
  constructor(
    private readonly members: MemberAdminService,
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
  ) {}

  private csrf(req: IdentityRequest): void {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
  }

  @Get('capabilities')
  capabilities(@Req() req: IdentityRequest) {
    return this.members.capabilities(req.identitySession ?? null);
  }

  @Get('threads')
  threads(@Req() req: IdentityRequest,
    @Query() query: Record<string, string | undefined>) {
    return this.members.listThreads(req.identitySession ?? null, query);
  }

  @Get('threads/:threadId/viewers')
  viewers(@Req() req: IdentityRequest, @Param('threadId') threadId: string) {
    return this.members.listThreadViewers(
      req.identitySession ?? null, assertUuid(threadId, 'threadId'));
  }

  @Get('members/:userId/grants')
  grants(@Req() req: IdentityRequest, @Param('userId') id: string) {
    return this.members.listMemberGrants(req.identitySession ?? null, userId(id));
  }

  @Post('members/:userId/grants')
  @HttpCode(201)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.grant.create')
  createGrant(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Body() body: unknown) {
    this.csrf(req);
    return this.members.createGrant(req.identitySession ?? null, userId(id), body);
  }

  @Delete('members/:userId/grants/:grantId')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.grant.revoke')
  revokeGrant(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Param('grantId') grantId: string, @Body() body: unknown) {
    this.csrf(req);
    return this.members.revokeGrant(req.identitySession ?? null, userId(id),
      assertUuid(grantId, 'grantId'), body);
  }

  @Post('members/:userId/role')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.role.change')
  changeRole(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Body() body: unknown) {
    this.csrf(req);
    return this.members.changeRole(req.identitySession ?? null, userId(id), body);
  }

  @Post('members/:userId/lock')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.lock')
  lock(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Body() body: unknown) {
    this.csrf(req);
    return this.members.setLocked(req.identitySession ?? null, userId(id), true, body);
  }

  @Post('members/:userId/unlock')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.unlock')
  unlock(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Body() body: unknown) {
    this.csrf(req);
    return this.members.setLocked(req.identitySession ?? null, userId(id), false, body);
  }

  @Post('members/:userId/sessions/revoke')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('member.sessions.revoke')
  revokeSessions(@Req() req: IdentityRequest, @Param('userId') id: string,
    @Body() body: unknown) {
    this.csrf(req);
    return this.members.revokeMemberSessions(
      req.identitySession ?? null, userId(id), body);
  }
}
