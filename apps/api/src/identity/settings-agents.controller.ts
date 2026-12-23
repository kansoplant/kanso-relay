/**
 * Settings S2 endpoints (plan v0.4 §5): a cookie-session-only
 * controller under `/identity/settings/*`, separate from the
 * Bearer `/admin/*` surface — the two credential kinds never
 * share a controller or guard. HumanSessionGuard enforces
 * dual-credential rejection (403), CSRF origin on mutations and
 * Gate A; SensitiveActionGuard enforces Gate B one-shot
 * confirmation on mutations (ADR-0028); the service adds
 * Owner-only policy + rate limit. Controllers only route.
 */
import {
  Body, Controller, Get, HttpCode, Param, Post, Query, Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { assertUuid } from '../common/validation';
import { CurrentHuman, HumanSessionGuard } from './human-session.guard';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';
import type { HumanPrincipal } from './human-principal';
import { rethrowWithRetryAfter } from './invite-http';
import { SettingsAgentsService } from './settings-agents.service';

@Controller('identity/settings')
@UseGuards(HumanSessionGuard, SensitiveActionGuard)
export class SettingsAgentsController {
  constructor(private readonly agents: SettingsAgentsService) {}

  /** Every handler funnels rate-limit errors to Retry-After. */
  private async run<T>(res: Response, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      rethrowWithRetryAfter(error, res);
    }
  }

  @Get('agents')
  listAgents(
    @CurrentHuman() principal: HumanPrincipal,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.listAgents(principal, query));
  }

  @Post('agents')
  @HttpCode(201)
  @SensitiveAction('agent.create')
  createAgent(
    @CurrentHuman() principal: HumanPrincipal,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.createAgent(principal, body));
  }

  @Get('agents/:agentId')
  getAgent(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('agentId') agentId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () =>
      this.agents.getAgent(principal, assertUuid(agentId, 'agentId')));
  }

  @Post('agents/:agentId/suspend')
  @HttpCode(200)
  @SensitiveAction('agent.suspend')
  suspendAgent(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('agentId') agentId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.suspendAgent(
      principal, assertUuid(agentId, 'agentId'), body));
  }

  @Post('agents/:agentId/reactivate')
  @HttpCode(200)
  @SensitiveAction('agent.reactivate')
  reactivateAgent(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('agentId') agentId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.reactivateAgent(
      principal, assertUuid(agentId, 'agentId'), body));
  }

  @Get('agents/:agentId/tokens')
  listTokens(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('agentId') agentId: string,
    @Query() query: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.listTokens(
      principal, assertUuid(agentId, 'agentId'), query));
  }

  @Post('agents/:agentId/tokens')
  @HttpCode(201)
  @SensitiveAction('agent-token.issue')
  issueToken(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('agentId') agentId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.issueToken(
      principal, assertUuid(agentId, 'agentId'), body));
  }

  @Post('tokens/:tokenId/rotate')
  @HttpCode(200)
  @SensitiveAction('agent-token.rotate')
  rotateToken(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('tokenId') tokenId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.rotateToken(
      principal, assertUuid(tokenId, 'tokenId'), body));
  }

  @Post('tokens/:tokenId/revoke')
  @HttpCode(200)
  @SensitiveAction('agent-token.revoke')
  revokeToken(
    @CurrentHuman() principal: HumanPrincipal,
    @Param('tokenId') tokenId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.run(res, () => this.agents.revokeToken(
      principal, assertUuid(tokenId, 'tokenId'), body));
  }
}
