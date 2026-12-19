import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { normalizePagination } from '../common/pagination';
import { assertUuid } from '../common/validation';
import { AuditService } from '../audit/audit.service';
import { AdminService } from './admin.service';
import { BreakGlassDto } from './dto/admin.dto';

/** Admin audit, retention and metadata-only break-glass endpoints. */
@Controller('admin')
@UseGuards(BearerAuthGuard, AdminGuard)
export class AdminOperationsController {
  constructor(
    private readonly audit: AuditService,
    private readonly admin: AdminService,
  ) {}

  @Get('audit-logs')
  listAuditLogs(@CurrentAgent() admin: AuthenticatedAgent, @Query() query: Record<string, unknown>) {
    return this.audit.list({
      tenantId: admin.tenantId,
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
