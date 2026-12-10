/**
 * AuditModule — owns the `audit_logs` table (ARCHITECTURE.md §2.1).
 *
 * Only this module writes audit rows; every other module records through
 * the exported `AuditService`. The retention purge job (Worker B) calls
 * `AuditService.purgeExpired()` — this module owns no scheduler.
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditLog } from '../database/entities/audit-log.entity';
import { AuditService } from './audit.service';

@Module({
  imports: [TypeOrmModule.forFeature([AuditLog])],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
