/**
 * AuthModule — owns the `agent_tokens` table (ARCHITECTURE.md §2.1).
 *
 * Exports `AuthService` (token verification), `TokensService` (issue /
 * list / rotate / revoke), `RateLimiterService` (shared by the REST guard
 * and the MCP auth path in Worker C), and the two guards. `AdminGuard`
 * must always run after `BearerAuthGuard` — controllers apply both,
 * in that order.
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { AgentToken } from '../database/entities/agent-token.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { AuditModule } from '../audit/audit.module';
import { AdminGuard } from './admin.guard';
import { AuthService } from './auth.service';
import { BearerAuthGuard } from './bearer-auth.guard';
import { MeController } from './me.controller';
import { RateLimiterService } from './rate-limiter.service';
import { TokensService } from './tokens.service';
import { ViewerTokensService } from './viewer-tokens.service';
import { OwnerGuard, RejectViewerGuard, ViewerGuard } from './viewer.guard';
import { PreAuthRateLimiter } from '../common/pre-auth-rate-limiter.service';

@Module({
  imports: [TypeOrmModule.forFeature([AgentToken, ViewerToken, Agent]), AuditModule],
  controllers: [MeController],
  providers: [
    AuthService,
    TokensService,
    ViewerTokensService,
    RateLimiterService,
    PreAuthRateLimiter,
    BearerAuthGuard,
    AdminGuard,
    ViewerGuard,
    OwnerGuard,
    RejectViewerGuard,
  ],
  exports: [
    AuthService,
    TokensService,
    ViewerTokensService,
    RateLimiterService,
    PreAuthRateLimiter,
    BearerAuthGuard,
    AdminGuard,
    ViewerGuard,
    OwnerGuard,
    RejectViewerGuard,
  ],
})
export class AuthModule {}
