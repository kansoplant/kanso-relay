import { Controller, Get, UseGuards } from '@nestjs/common';
import type { AdminHealthResponse, HealthResponse } from '@kanso-relay/shared';
import { AppService } from './app.service';
import { AdminGuard } from './auth/admin.guard';
import { BearerAuthGuard } from './auth/bearer-auth.guard';
import { CurrentAgent } from './auth/current-agent.decorator';
import type { AuthenticatedAgent } from './auth/authenticated-agent';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  /** No auth (rest.md §5.1). Always 200 unless the process is dead. */
  @Get('health')
  getHealth(): Promise<HealthResponse> {
    return this.appService.getHealth();
  }

  /**
   * Admin health (rest.md §5.1): the public shape plus queue depth.
   * Same guards as every other admin route — BearerAuthGuard first
   * (verifies the token, rate-limits the agent), then AdminGuard
   * (requires `scope = admin`). A messaging token gets 403.
   */
  @Get('admin/health')
  @UseGuards(BearerAuthGuard, AdminGuard)
  getAdminHealth(@CurrentAgent() admin: AuthenticatedAgent): Promise<AdminHealthResponse> {
    return this.appService.getAdminHealth(admin.tenantId);
  }
}
