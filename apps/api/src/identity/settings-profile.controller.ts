/**
 * Settings S4 endpoints (plan v0.4 §3 S4 + §5): personal profile
 * and own-account security under `/identity/settings/profile/*`.
 * Every human role may manage only their own account — identity
 * comes from the cookie-session principal, never the body.
 * HumanSessionGuard enforces dual-credential rejection (403),
 * CSRF origin on mutations and Gate A; SensitiveActionGuard
 * enforces Gate B one-shot confirmation on password/TOTP/backup
 * actions (ADR-0028); the service adds rate limits and audit.
 * Library account
 * routes stay off the allowlist (see better-auth-account.ts).
 * Controllers only route; Set-Cookie rotation is forwarded.
 */
import {
  Body, Controller, Get, HttpCode, Patch, Post, Req, Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentHuman, HumanSessionGuard } from './human-session.guard';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';
import type { HumanPrincipal } from './human-principal';
import type { IdentityRequest } from './identity.middleware';
import { rethrowWithRetryAfter } from './invite-http';
import {
  SettingsProfileService, type ProfileMutationOutcome,
} from './settings-profile.service';

@Controller('identity/settings/profile')
@UseGuards(HumanSessionGuard, SensitiveActionGuard)
export class SettingsProfileController {
  constructor(private readonly profile: SettingsProfileService) {}

  /** Rate-limit errors gain Retry-After; rotation cookies forward. */
  private async run<T>(
    res: Response,
    fn: () => Promise<ProfileMutationOutcome<T>>,
  ): Promise<T> {
    try {
      const { data, setCookies } = await fn();
      if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
      return data;
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Get()
  async getProfile(
    @CurrentHuman() principal: HumanPrincipal,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      return await this.profile.getProfile(principal);
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Patch()
  @HttpCode(200)
  updateDisplayName(
    @CurrentHuman() principal: HumanPrincipal,
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.profile.updateDisplayName(principal, req.headers, body));
  }

  @Post('change-password')
  @HttpCode(200)
  @SensitiveAction('profile.password.change')
  changePassword(
    @CurrentHuman() principal: HumanPrincipal,
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.profile.changePassword(principal, req.headers, body));
  }

  @Post('totp/disable')
  @HttpCode(200)
  @SensitiveAction('profile.totp.disable')
  disableTotp(
    @CurrentHuman() principal: HumanPrincipal,
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.profile.disableTotp(principal, req.headers, body));
  }

  @Post('totp/backup-codes')
  @HttpCode(200)
  @SensitiveAction('profile.backup-codes.regenerate')
  regenerateBackupCodes(
    @CurrentHuman() principal: HumanPrincipal,
    @Req() req: IdentityRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.profile.regenerateBackupCodes(principal, req.headers, body));
  }
}
