/**
 * AgentsModule — owns the `agents` table (ARCHITECTURE.md §2.1).
 * Imported by `app.module.ts` (M2 wiring) and by `PortsModule`.
 */
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { AuditModule } from '../audit/audit.module';
import { AgentsService } from './agents.service';

@Module({
  imports: [TypeOrmModule.forFeature([Agent]), AuditModule],
  providers: [AgentsService],
  exports: [AgentsService],
})
export class AgentsModule {}
