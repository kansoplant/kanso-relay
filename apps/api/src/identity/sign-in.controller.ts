/**
 * Email sign-in two-factor completion (Relay-owned): the library
 * answers sign-in with a challenge when TOTP is enabled; this
 * verifies the code and records Gate A assurance (one entry).
 */
import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { IdentityRequest } from './identity.middleware';
import { SessionActionsService } from './session-actions.service';

@Controller('identity/sign-in')
export class SignInController {
  constructor(private readonly actions: SessionActionsService) {}

  @Post('verify-code')
  @HttpCode(200)
  async verifySignInCode(
    @Req() req: IdentityRequest,
    @Body() body: { code?: string; method?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const method = body?.method === 'backup-code' ? 'backup-code' : 'totp';
    const { setCookies } = await this.actions.verifySignInCode(
      req.headers,
      body?.code ?? '',
      method,
    );
    if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
    return { ok: true };
  }
}
