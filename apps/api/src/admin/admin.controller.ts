/**
 * AdminController — all `/admin/*` endpoints (rest.md §5.3, §5.4,
 * §5.5 admin threads, §5.7–§5.9). Admin is orchestration, not a bypass (ARCHITECTURE.md
 * §4.5): every handler calls the owning module's service and every
 * mutation is audit-logged by that service (or by `AdminService` for
 * break-glass).
 *
 * Auth: `BearerAuthGuard` first (verifies the token, rate-limits the
 * agent), then `AdminGuard` (requires `scope = admin`). A messaging
 * token on any endpoint here is a 403 FORBIDDEN.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AgentsService } from '../agents/agents.service';
import { CreateAgentDto, UpdateAgentDto } from '../agents/dto/agents.dto';
import { AdminGuard } from '../auth/admin.guard';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { IssueTokenDto } from '../auth/dto/tokens.dto';
import { TokensService } from '../auth/tokens.service';
import { AuditService } from '../audit/audit.service';
import { normalizePagination } from '../common/pagination';
import { assertEnum, assertUuid } from '../common/validation';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessageStatus } from '../database/entities/message.entity';
import { MessagingService } from '../messaging/messaging.service';
import { PolicyService } from '../policy/policy.service';
import { QueueService } from '../queue/queue.service';
import { AdminService } from './admin.service';
import { BreakGlassDto } from './dto/admin.dto';
import { AddAllowlistDto } from './dto/allowlist.dto';

@Controller('admin')
@UseGuards(BearerAuthGuard, AdminGuard)
export class AdminController {
  constructor(
    private readonly agents: AgentsService,
    private readonly tokens: TokensService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly admin: AdminService,
    private readonly policy: PolicyService,
    private readonly messaging: MessagingService,
  ) {}

  // ---- Agents (rest.md §5.3) -------------------------------------------

  @Post('agents')
  createAgent(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Body() dto: CreateAgentDto,
  ) {
    return this.agents.createAgent({
      handle: dto.handle,
      displayName: dto.displayName,
      actor: admin.handle,
      actorAgentId: admin.agentId,
    });
  }

  @Get('agents')
  listAgents(@Query() query: Record<string, unknown>) {
    return this.agents.listAgents({
      status:
        typeof query.status === 'string' ? query.status : undefined,
      ...normalizePagination(query),
    });
  }

  @Get('agents/:id')
  getAgent(@Param('id') id: string) {
    return this.agents.getAgent(assertUuid(id, 'id'));
  }

  @Patch('agents/:id')
  updateAgent(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: UpdateAgentDto,
  ) {
    return this.agents.updateAgent(assertUuid(id, 'id'), {
      displayName: dto.displayName,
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
      scope: dto.scope,
      expiresAt: dto.expiresAt,
      actor: admin.handle,
      actorAgentId: admin.agentId,
    });
  }

  @Get('agents/:agentId/tokens')
  listTokens(
    @Param('agentId') agentId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.tokens.listTokens(assertUuid(agentId, 'agentId'), {
      ...normalizePagination(query),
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
    );
  }

  // ---- Allowlist (rest.md §5.10, ADR-0009) ------------------------------
  // M2 left these unwired (service-only); M3 wires them to PolicyService.
  // Every mutation is audit-logged by the service (allowlist.add /
  // allowlist.remove, metadata only).

  @Get('allowlist')
  listAllowlist(@Query() query: Record<string, unknown>) {
    const senderAgentId =
      typeof query.senderAgentId === 'string'
        ? assertUuid(query.senderAgentId, 'senderAgentId')
        : undefined;
    return this.policy.listAllowlist(senderAgentId, {
      ...normalizePagination(query),
    });
  }

  @Post('allowlist')
  addAllowlist(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Body() dto: AddAllowlistDto,
  ) {
    return this.policy.addAllowlistEntry(
      dto.senderAgentId,
      dto.recipientAgentId,
      admin.handle,
      admin.agentId,
    );
  }

  @Delete('allowlist/:senderId/:recipientId')
  @HttpCode(200)
  removeAllowlist(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('senderId') senderId: string,
    @Param('recipientId') recipientId: string,
  ) {
    return this.policy.removeAllowlistEntry(
      assertUuid(senderId, 'senderId'),
      assertUuid(recipientId, 'recipientId'),
      admin.handle,
      admin.agentId,
    );
  }

  // ---- Queues (rest.md §5.7) -------------------------------------------

  @Get('queues')
  queueDepth() {
    return this.queue.queueDepth();
  }

  // ---- Threads (rest.md §5.5, M5 admin scope — ADR-0013) ---------------
  // Admin sees metadata of EVERY thread, no membership required
  // (Owner approval 2026-12-08 09:55). Metadata only — never content;
  // reading content still requires break-glass inspect (§5.8) with
  // per-instance Owner approval + audit. Agent tokens on `/threads`
  // remain membership-scoped; nothing here widens them.

  @Get('threads')
  listAllThreads(@Query() query: Record<string, unknown>) {
    const { limit, offset } = normalizePagination(query);
    const kind = assertEnum(query.kind, Object.values(ThreadKind), 'kind');
    return this.messaging.listAllThreads({ limit, offset, kind });
  }

  @Get('threads/:id')
  getThreadAsAdmin(@Param('id') id: string) {
    return this.messaging.getThreadAsAdmin(assertUuid(id, 'id'));
  }

  @Get('threads/:id/messages')
  listThreadMessagesAsAdmin(
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ) {
    const { limit, offset } = normalizePagination(query);
    const status = assertEnum(
      query.status,
      Object.values(MessageStatus),
      'status',
    );
    return this.messaging.listMessagesAsAdmin(assertUuid(id, 'id'), {
      limit,
      offset,
      status,
    });
  }

  @Get('queues/dead-letter')
  listDeadLetter(@Query() query: Record<string, unknown>) {
    return this.queue.listDeadLetter({ ...normalizePagination(query) });
  }

  // ---- Audit log (rest.md §5.9) ----------------------------------------

  @Get('audit-logs')
  listAuditLogs(@Query() query: Record<string, unknown>) {
    return this.audit.list({
      actor: typeof query.actor === 'string' ? query.actor : undefined,
      action: typeof query.action === 'string' ? query.action : undefined,
      targetType:
        typeof query.targetType === 'string' ? query.targetType : undefined,
      targetId:
        typeof query.targetId === 'string' ? query.targetId : undefined,
      from: typeof query.from === 'string' ? query.from : undefined,
      to: typeof query.to === 'string' ? query.to : undefined,
      ...normalizePagination(query),
    });
  }

  // ---- Retention (rest.md §6) -----------------------------------------
  // Manual/backfill trigger for the daily retention job. The in-process
  // 24 h timer resets on restart, so after downtime an operator runs
  // this to catch up instead of waiting up to a day. Admin-scoped like
  // every other route here (BearerAuthGuard + AdminGuard); the run is
  // audit-logged by AdminService (`retention.run`, counts only).

  @Post('retention/run')
  @HttpCode(200)
  runRetention(@CurrentAgent() admin: AuthenticatedAgent) {
    return this.admin.runRetention(admin);
  }

  // ---- Break-glass purge & inspect (rest.md §5.8) ----------------------

  @Post('messages/:id/purge')
  @HttpCode(200)
  purgeMessage(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: BreakGlassDto,
  ) {
    return this.admin.purgeMessage(
      assertUuid(id, 'id'),
      dto.reason,
      admin,
    );
  }

  @Post('messages/:id/inspect')
  @HttpCode(200)
  inspectMessage(
    @CurrentAgent() admin: AuthenticatedAgent,
    @Param('id') id: string,
    @Body() dto: BreakGlassDto,
  ) {
    return this.admin.inspectMessage(
      assertUuid(id, 'id'),
      dto.reason,
      admin,
    );
  }
}
