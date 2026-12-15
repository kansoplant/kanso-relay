/**
 * AdminModule — owns no tables (ARCHITECTURE.md §2.1). It orchestrates
 * the owning modules' services for the `/admin/*` REST endpoints and
 * provides `AdminService` for the two break-glass operations
 * (purge/inspect) that no other module implements.
 */
import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { DatabaseModule } from '../database/database.module';
import { MessagingModule } from '../messaging/messaging.module';
import { PolicyModule } from '../policy/policy.module';
import { QueueModule } from '../queue/queue.module';
import { RetentionModule } from '../retention/retention.module';
import { AdminIdentityController } from './admin-identity.controller';
import { AdminOperationsController } from './admin-operations.controller';
import { AdminPolicyController } from './admin-policy.controller';
import { AdminService } from './admin.service';

@Module({
  imports: [
    AuthModule,
    AgentsModule,
    AuditModule,
    PolicyModule,
    QueueModule,
    DatabaseModule,
    MessagingModule,
    RetentionModule,
  ],
  controllers: [
    AdminIdentityController,
    AdminPolicyController,
    AdminOperationsController,
  ],
  providers: [AdminService],
  exports: [AdminService],
})
export class AdminModule {}
