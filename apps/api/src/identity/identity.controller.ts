/**
 * Relay identity endpoints (human session cookie). Auth-library
 * routes live under /api/auth/* behind the allowlist middleware;
 * these are the Relay-owned surfaces: principal, step-up, device
 * sessions (token-redacted), active organization.
 */
import { All, Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { NotFoundError, ValidationError } from '../common/errors';
import type { IdentityRequest } from './identity.middleware';
import { IdentityService } from './identity.service';

@Controller('identity')
export class IdentityController {
  constructor(private readonly identity: IdentityService) {}

  @Get('me')
  me(@Req() req: IdentityRequest) {
    return this.identity.me(req.identitySession ?? null);
  }

  @Post('step-up')
  @HttpCode(200)
  async stepUp(
    @Req() req: IdentityRequest,
    @Body() body: { code?: string; method?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const method = body?.method === 'backup-code' ? 'backup-code' : 'totp';
    const { setCookies } = await this.identity.stepUp(
      req.identitySession ?? null,
      req.headers,
      body?.code ?? '',
      method,
    );
    if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
    return { ok: true };
  }

  @Get('sessions')
  sessions(@Req() req: IdentityRequest) {
    return this.identity.listSessions(req.identitySession ?? null);
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  revokeOthers(@Req() req: IdentityRequest) {
    return this.identity.revokeOtherSessions(req.identitySession ?? null);
  }

  @Post('sessions/:sessionId/revoke')
  @HttpCode(200)
  revoke(
    @Req() req: IdentityRequest,
    @Param('sessionId') sessionId: string,
  ) {
    if (!sessionId || sessionId.length > 128) {
      throw new ValidationError('sessionId is invalid', { field: 'sessionId' });
    }
    return this.identity.revokeSession(req.identitySession ?? null, sessionId);
  }

  @Post('active-organization')
  @HttpCode(200)
  switchOrganization(
    @Req() req: IdentityRequest,
    @Body() body: { organizationId?: string },
  ) {
    if (!body?.organizationId || typeof body.organizationId !== 'string') {
      throw new ValidationError('organizationId is required', {
        field: 'organizationId',
      });
    }
    return this.identity.switchOrganization(
      req.identitySession ?? null,
      body.organizationId,
    );
  }
}

/**
 * Catch-all so Nest routing matches /api/auth/* and the identity
 * middleware (allowlist + wrappers + library handler) runs. The
 * middleware always responds for auth paths; this handler is only a
 * backstop and must never serve library routes itself.
 */
@Controller('api/auth')
export class IdentityAuthController {
  @All('*path')
  unreachable(): never {
    throw new NotFoundError('Not found');
  }
}
