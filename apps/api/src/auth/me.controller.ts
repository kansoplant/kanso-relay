/**
 * `GET /me` — identity of the caller, from the already-verified Bearer
 * token (rest.md §5.2). Works for agent (`messaging`) and admin tokens
 * alike; it performs no authorisation beyond authentication.
 */
import { Controller, Get, UseGuards } from '@nestjs/common';
import type { WhoAmIResponse } from '@kanso-relay/shared';
import { UnauthorizedError } from '../common/errors';
import type { AuthenticatedAgent } from './authenticated-agent';
import { BearerAuthGuard } from './bearer-auth.guard';
import { CurrentAgent } from './current-agent.decorator';

@Controller()
@UseGuards(BearerAuthGuard)
export class MeController {
  @Get('me')
  getMe(
    @CurrentAgent() agent: AuthenticatedAgent | undefined,
  ): WhoAmIResponse {
    if (!agent) {
      // Unreachable when BearerAuthGuard ran (it always sets request.user
      // or throws), but the decorator type allows undefined.
      throw new UnauthorizedError('Authentication required');
    }
    return {
      agentId: agent.agentId,
      handle: agent.handle,
      displayName: agent.displayName,
      title: agent.title ?? null,
      scope: agent.scope,
      status: agent.status,
    };
  }
}
