/**
 * Relay identity endpoints (human session cookie). Auth-library
 * routes live under /api/auth/* behind the allowlist middleware;
 * these are the Relay-owned surfaces: principal, step-up, device
 * sessions (token-redacted), active organization.
 */
import { All, Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../common/errors';
import type { IdentityRequest } from './identity.middleware';
import { IdentityService } from './identity.service';
import { MailOutboxService } from './mail-outbox.service';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import { viewerFallbackEnabled } from '../auth/viewer-fallback';
import type { IdentityCapabilitiesDto } from '@kanso-relay/shared';

@Controller('identity')
export class IdentityController {
  constructor(
    private readonly identity: IdentityService,
    private readonly mailOutbox: MailOutboxService,
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
  ) {}

  /**
   * Public sign-in capabilities (no session): the login page hides
   * forgot-password when mail is disabled, Google when not
   * configured, and the kv_ fallback while its kill switch is off.
   * Booleans only — no provider/host/secret detail.
   */
  @Get('sign-in-capabilities')
  capabilities(): IdentityCapabilitiesDto {
    return {
      identityEnabled: this.config.enabled,
      mailEnabled: this.config.enabled && this.config.mailEnabled,
      googleAvailable: Boolean(
        this.config.enabled && this.config.googleClientId),
      viewerFallbackEnabled: viewerFallbackEnabled(),
    };
  }

  @Get('me')
  me(@Req() req: IdentityRequest) {
    return this.identity.me(req.identitySession ?? null);
  }

  /** Landing capability: participant/admin/owner → Messages, monitor → Monitor. */
  @Get('routing')
  routing(@Req() req: IdentityRequest) {
    return this.identity.routing(req.identitySession ?? null);
  }

  /**
   * Mail outbox health (counts/dead-letter, no recipient or URL
   * material). Owner/admin with the privileged gate passed only.
   */
  @Get('mail-health')
  async mailHealth(@Req() req: IdentityRequest) {
    const capability = await this.identity.routing(
      req.identitySession ?? null);
    if (
      capability.gate !== 'ok' ||
      (capability.role !== 'owner' && capability.role !== 'admin')
    ) {
      throw new ForbiddenError('Step-up required', {
        identityCode: capability.gate === 'ok'
          ? 'mail_health_forbidden'
          : capability.gate,
      });
    }
    return this.mailOutbox.health();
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
