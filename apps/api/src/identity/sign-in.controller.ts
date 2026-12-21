/**
 * Email sign-in two-factor completion (Relay-owned): the library
 * answers sign-in with a challenge when TOTP is enabled; this
 * verifies the code and records the step-up proof (one entry).
 */
import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { IdentityRequest } from './identity.middleware';
import { IdentityService } from './identity.service';

@Controller('identity/sign-in')
export class SignInController {
  constructor(private readonly identity: IdentityService) {}

  @Post('verify-code')
  @HttpCode(200)
  async verifySignInCode(
    @Req() req: IdentityRequest,
    @Body() body: { code?: string; method?: string },
    @Res({ passthrough: true }) res: Response,
  ) {
    const method = body?.method === 'backup-code' ? 'backup-code' : 'totp';
    const { setCookies } = await this.identity.verifySignInCode(
      req.headers,
      body?.code ?? '',
      method,
    );
    if (setCookies.length > 0) res.setHeader('set-cookie', setCookies);
    return { ok: true };
  }
}
