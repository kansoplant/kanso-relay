/**
 * Invite acceptance endpoints (Slice 2): preview, password
 * accept, Google start/complete. Tokens travel in request
 * bodies (never URLs), so they stay out of access logs. The
 * Google binding secret travels only in an HttpOnly cookie.
 */
import {
  Body, Controller, HttpCode, Inject, Post, Req, Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import {
  assertCsrfOrigin,
  bindingCookieHeader,
  clientIp,
  readBindingCookie,
  rethrowWithRetryAfter,
} from './invite-http';
import type { IdentityRequest } from './identity.middleware';
import { InviteAcceptService } from './invite-accept.service';

@Controller('identity/invites/accept')
export class InviteAcceptController {
  constructor(
    private readonly accept: InviteAcceptService,
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
  ) {}

  @Post('preview')
  @HttpCode(200)
  async preview(
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, false);
    try {
      return await this.accept.previewInvite(body, clientIp(req));
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Post('password')
  @HttpCode(200)
  async password(
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, false);
    try {
      const result = await this.accept.acceptPassword(body, clientIp(req));
      if (result.setCookies.length > 0) {
        res.setHeader('set-cookie', result.setCookies);
      }
      const dto = { ...result, setCookies: undefined };
      return dto;
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Post('google/start')
  @HttpCode(200)
  async googleStart(
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, false);
    try {
      const result = await this.accept.googleStart(body, clientIp(req));
      res.setHeader('set-cookie', bindingCookieHeader(
        result.bindingSecret, result.bindingExpiresInSeconds));
      const dto = { ...result, bindingSecret: undefined };
      return dto;
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Post('google/complete')
  @HttpCode(200)
  async googleComplete(
    @Req() req: IdentityRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Cookie-authenticated: trusted Origin proof required.
    assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
    try {
      const result = await this.accept.googleComplete(
        req.identitySession ?? null,
        readBindingCookie(req.headers.cookie),
        clientIp(req),
      );
      res.setHeader('set-cookie', bindingCookieHeader('', 0));
      return result;
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }
}
