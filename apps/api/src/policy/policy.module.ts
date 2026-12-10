/**
 * PolicyModule — owns the `allowlist_entries` table (ARCHITECTURE.md §2.1).
 *
 * `PolicyService.canMessage()` is the single check point for send-time
 * allowlist enforcement; Worker B/C call it instead of reading the
 * table directly. The REST endpoints for allowlist administration are
 * wired in `AdminController` (M3) on top of this service, which also
 * writes the audit rows (`allowlist.add` / `allowlist.remove`).
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { AllowlistEntry } from '../database/entities/allowlist-entry.entity';
import { AuditModule } from '../audit/audit.module';
import { PolicyService } from './policy.service';

@Module({
  imports: [TypeOrmModule.forFeature([AllowlistEntry, Agent]), AuditModule],
  providers: [PolicyService],
  exports: [PolicyService],
})
export class PolicyModule {}
