/**
 * Settings S3a/S3b endpoints (plan v0.4 §5): cookie-session-only
 * routes under `/identity/settings/*`, separate from the Bearer
 * `/admin/*` surface. HumanSessionGuard enforces dual-credential
 * rejection (403), CSRF origin on mutations and Gate A;
 * SensitiveActionGuard enforces Gate B on allowlist mutations
 * and on reading the audit log (Nhật ký is sensitive, ADR-0028);
 * the service adds the role matrix + rate limit.
 * Controllers only route.
 */
import {
  Body, Controller, Delete, Get, HttpCode, Param, Post, Query,
  Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { assertUuid } from '../common/validation';
import { CurrentHuman, HumanSessionGuard } from './human-session.guard';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';
import type { HumanPrincipal } from './human-principal';
import { rethrowWithRetryAfter } from './invite-http';
import { SettingsSecurityService } from './settings-security.service';

@Controller('identity/settings')
@UseGuards(HumanSessionGuard, SensitiveActionGuard)
export class SettingsSecurityController {
  constructor(private readonly security: SettingsSecurityService) {}

  /** Every handler funnels rate-limit errors to Retry-After. */
  private async run<T>(res: Response, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Get('allowlist')
  listAllowlist(
    @CurrentHuman() principal: HumanPrincipal,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.security.listAllowlist(principal, query));
  }

  @Post('allowlist')
  @HttpCode(201)
  @SensitiveAction('allowlist.add')
  addAllowlist(
    @CurrentHuman() principal: HumanPrincipal,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.security.addAllowlist(principal, body));
  }

  @Delete('allowlist/:senderId/:recipientId')
  @HttpCode(200)
  @SensitiveAction('allowlist.remove')
  removeAllowlist(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('senderId') senderId: string,
    @Param('recipientId') recipientId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.security.removeAllowlist(
      principal,
      assertUuid(senderId, 'senderId'),
      assertUuid(recipientId, 'recipientId'),
    ));
  }

  @Get('audit-logs')
  @SensitiveAction('audit-logs.view')
  listAudit(
    @CurrentHuman() principal: HumanPrincipal,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.security.listAudit(principal, query));
  }

  @Get('system-security')
  systemSecurity(
    @CurrentHuman() principal: HumanPrincipal,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.security.systemSecurity(principal));
  }
}
