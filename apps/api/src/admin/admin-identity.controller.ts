import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { normalizePagination } from '../common/pagination';
import { assertUuid } from '../common/validation';
import { AgentsService } from '../agents/agents.service';
import { CreateAgentDto, UpdateAgentDto } from '../agents/dto/agents.dto';
import { IssueTokenDto } from '../auth/dto/tokens.dto';
import { TokensService } from '../auth/tokens.service';

/** Admin agent and token endpoints. */
@Controller('admin')
@UseGuards(BearerAuthGuard, AdminGuard)
export class AdminIdentityController {
  constructor(
    private readonly agents: AgentsService,
    private readonly tokens: TokensService,
  ) {}


  @Post('agents')
  createAgent(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Body() dto: CreateAgentDto,
  ) {
    return this.agents.createAgent({
      handle: dto.handle,
      displayName: dto.displayName,
      title: dto.title,
      actor: admin.handle,
      actorAgentId: admin.agentId,
      tenantId: admin.tenantId,
    });
  }

  @Get('agents')
  listAgents(@CurrentAgent() admin: AuthenticatedAgent, @Query() query: Record<string, unknown>) {
    return this.agents.listAgents({
      tenantId: admin.tenantId,
      status:
        typeof query.status === 'string' ? query.status : undefined,
      ...normalizePagination(query),
    });
  }

  @Get('agents/:id')
  getAgent(@CurrentAgent() admin: AuthenticatedAgent, @Param('id') id: string) {
    return this.agents.getAgent(assertUuid(id, 'id'), admin.tenantId);
  }

  @Patch('agents/:id')
  updateAgent(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: UpdateAgentDto,
  ) {
    return this.agents.updateAgent(assertUuid(id, 'id'), {
      tenantId: admin.tenantId,
      displayName: dto.displayName,
      title: dto.title,
      status: dto.status,
      actor: admin.handle,
      actorAgentId: admin.agentId,
    });
  }

  // ---- Tokens (rest.md §5.4) -------------------------------------------

  @Post('agents/:agentId/tokens')
  issueToken(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('agentId') agentId: string,
    @Body() dto: IssueTokenDto,
  ) {
    return this.tokens.issueToken(assertUuid(agentId, 'agentId'), {
      tenantId: admin.tenantId,
      scope: dto.scope,
      expiresAt: dto.expiresAt,
      actor: admin.handle,
      actorAgentId: admin.agentId,
    });
  }

  @Get('agents/:agentId/tokens')
  listTokens(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('agentId') agentId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.tokens.listTokens(assertUuid(agentId, 'agentId'), {
      ...normalizePagination(query),
      tenantId: admin.tenantId,
    });
  }

  @Post('tokens/:tokenId/rotate')
  rotateToken(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('tokenId') tokenId: string,
  ) {
    return this.tokens.rotateToken(
      assertUuid(tokenId, 'tokenId'),
      admin.handle,
      admin.agentId,
      admin.tenantId,
    );
  }

  @Post('tokens/:tokenId/revoke')
  @HttpCode(200)
  revokeToken(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('tokenId') tokenId: string,
  ) {
    return this.tokens.revokeToken(
      assertUuid(tokenId, 'tokenId'),
      admin.handle,
      admin.agentId,
      admin.tenantId,
    );
  }

  // ---- Allowlist (rest.md §5.10, ADR-0009) ------------------------------
  // M2 left these unwired (service-only); M3 wires them to PolicyService.
  // Every mutation is audit-logged by the service (allowlist.add /
  // allowlist.remove, metadata only).

}
