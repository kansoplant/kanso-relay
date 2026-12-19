/**
 * Invite management + member list endpoints (Slice 2).
 * Cookie-session authenticated; mutations require a trusted
 * Origin (CSRF defense in depth). Authority/state live in
 * InviteService; controllers only route and shape responses.
 * Invite tokens never appear in responses.
 */
import {
  Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Query, Req, Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { assertUuid } from '../common/validation';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import { parseInviteStatusQuery } from './invite.dto';
import { assertCsrfOrigin, rethrowWithRetryAfter } from './invite-http';
import type { IdentityRequest } from './identity.middleware';
import { InviteService } from './invite.service';

@Controller('identity/invites')
export class InviteController {
  constructor(
    private readonly invites: InviteService,
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
  ) {}

  @Post()
  @HttpCode(201)
  async create(
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
    try {
      return await this.invites.createInvite(req.identitySession ?? null, body);
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Get()
  list(@Req() req: IdentityRequest, @Query('status') status?: string) {
    return this.invites.listInvites(
      req.identitySession ?? null, parseInviteStatusQuery(status));
  }

  @Get(':inviteId')
  get(@Req() req: IdentityRequest, @Param('inviteId') inviteId: string) {
    return this.invites.getInvite(
      req.identitySession ?? null, assertUuid(inviteId, 'inviteId'));
  }

  @Post(':inviteId/resend')
  @HttpCode(200)
  async resend(
    @Req() req: IdentityRequest,
    @Param('inviteId') inviteId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
    try {
      return await this.invites.resendInvite(
        req.identitySession ?? null, assertUuid(inviteId, 'inviteId'));
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Delete(':inviteId')
  @HttpCode(200)
  revoke(@Req() req: IdentityRequest, @Param('inviteId') inviteId: string) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
    return this.invites.revokeInvite(
      req.identitySession ?? null, assertUuid(inviteId, 'inviteId'));
  }
}

@Controller('identity/members')
export class MembersController {
  constructor(private readonly invites: InviteService) {}

  /** Read-only member list (role/lock management is Slice 3). */
  @Get()
  list(@Req() req: IdentityRequest) {
    return this.invites.listMembers(req.identitySession ?? null);
  }
}
