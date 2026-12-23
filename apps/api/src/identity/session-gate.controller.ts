/**
 * Session-gate endpoints (ADR-0028): soft-lock unlock, genuine-
 * activity heartbeat, Gate B confirmation issuance, and device
 * session list/revoke. Controllers only route; policy lives in
 * IdentityService + SessionGateService. Revoke handlers are
 * Gate B sensitive (one-shot action-bound confirmation).
 */
import {
  Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ValidationError } from '../common/errors';
import { HumanSessionGuard } from './human-session.guard';
import type { IdentityRequest } from './identity.middleware';
import { IdentityService } from './identity.service';
import { SessionActionsService } from './session-actions.service';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';

@Controller('identity')
export class SessionGateController {
  constructor(
    private readonly identity: IdentityService,
    private readonly actions: SessionActionsService,
  ) {}

  /** Soft-lock unlock: fresh Gate A assurance for this session. */
  @Post('session/unlock')
  @HttpCode(200)
  async unlock(
    @Req() req: IdentityRequest,
    @Body() body: { code?: string; method?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const method = body?.method === 'backup-code' ? 'backup-code' : 'totp';
    const { setCookies } = await this.actions.unlock(
      req.identitySession ?? null,
      req.headers,
      body?.code ?? '',
      method,
    );
    if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
    return { ok: true };
  }

  /**
   * Genuine-activity heartbeat (CSRF via middleware, rate limit in
   * service). Background polls must never call this.
   */
  @Post('session/activity')
  @HttpCode(200)
  activity(@Req() req: IdentityRequest) {
    return this.actions.heartbeat(req.identitySession ?? null);
  }

  /**
   * Gate B issuance: verify the code in place and mint the
   * one-shot action-bound confirmation the retry consumes.
   */
  @Post('sensitive-confirmations')
  @HttpCode(200)
  async confirmSensitive(
    @Req() req: IdentityRequest,
    @Body() body: {
      code?: string; method?: string;
      action?: string; payloadDigest?: string;
    },
    @Res({ passthrough: true }) res: Response,
  ) {
    const { setCookies, expiresAt } =
      await this.actions.confirmSensitive(
        req.identitySession ?? null,
        req.headers,
        {
          code: body?.code ?? '',
          method: body?.method === 'backup-code' ? 'backup-code' : 'totp',
          action: body?.action ?? '',
          payloadDigest: body?.payloadDigest ?? '',
        },
      );
    if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
    return { ok: true, expiresAt };
  }

  @Get('sessions')
  sessions(@Req() req: IdentityRequest) {
    return this.identity.listSessions(req.identitySession ?? null);
  }

  @Post('sessions/revoke-others')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('session.revoke-others')
  revokeOthers(@Req() req: IdentityRequest) {
    return this.identity.revokeOtherSessions(req.identitySession ?? null);
  }

  @Post('sessions/:sessionId/revoke')
  @HttpCode(200)
  @UseGuards(HumanSessionGuard, SensitiveActionGuard)
  @SensitiveAction('session.revoke')
  revoke(
    @Req() req: IdentityRequest,
    @Param('sessionId') sessionId: string,
  ) {
    if (!sessionId || sessionId.length > 128) {
      throw new ValidationError('sessionId is invalid', { field: 'sessionId' });
    }
    return this.identity.revokeSession(req.identitySession ?? null, sessionId);
  }

}
