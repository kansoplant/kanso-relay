import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { AdminModule } from './admin/admin.module';
import { AssetsModule } from './assets/assets.module';
import { AgentsModule } from './agents/agents.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { SecurityHeadersMiddleware } from './common/security-headers.middleware';
import { PreAuthRateLimitMiddleware } from './common/pre-auth-rate-limit.middleware';
import { CryptoModule } from './crypto/crypto.module';
import { DatabaseModule } from './database/database.module';
import { McpModule } from './mcp/mcp.module';
import { MessagingModule } from './messaging/messaging.module';
import { PolicyModule } from './policy/policy.module';
import { PortsModule } from './ports/ports.module';
import { QueueModule } from './queue/queue.module';
import { RetentionModule } from './retention/retention.module';
import { ViewerModule } from './viewer/viewer.module';
import { DirectoryModule } from './directory/directory.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ActivityModule } from './activity/activity.module';
import { ProfileSearchModule } from './profile-search/profile-search.module';
import { IdentityModule } from './identity/identity.module';
import { DecisionsModule } from './decisions/decisions.module';
import { DeliveryModule } from './delivery/delivery.module';

/**
 * AppModule — wires all M2 modules, including the REST controllers
 * (in their owning modules) and the MCP endpoint (`McpModule`).
 * `AppService` (health) needs `QueueService`, provided by
 * `QueueModule` below.
 *
 * Middleware is registered here (not in main.ts) so every app built
 * from this module — production bootstrap and e2e suites alike — gets
 * it. Nest middleware runs before guards, which is what the pre-auth
 * rate limit relies on (finding 4.7d).
 */
@Module({
  controllers: [AppController],
  imports: [
    DatabaseModule,
    AuditModule,
    AuthModule,
    AgentsModule,
    PolicyModule,
    PortsModule,
    CryptoModule,
    MessagingModule,
    AssetsModule,
    QueueModule,
    RetentionModule,
    AdminModule,
    McpModule,
    ViewerModule,
    DirectoryModule,
    NotificationsModule,
    ActivityModule,
    ProfileSearchModule,
    // M9 Slice 1 human identity; inert unless IDENTITY_ENABLED=true.
    IdentityModule.register(),
    DecisionsModule,
    DeliveryModule,
  ],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer
      .apply(SecurityHeadersMiddleware, PreAuthRateLimitMiddleware)
      .forRoutes('*');
  }
}
