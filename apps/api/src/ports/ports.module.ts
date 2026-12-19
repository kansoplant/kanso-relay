import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module';
import { AgentsService } from '../agents/agents.service';
import { AuditModule } from '../audit/audit.module';
import { AuditService } from '../audit/audit.service';
import { PolicyModule } from '../policy/policy.module';
import { PolicyService } from '../policy/policy.service';
import {
  AGENT_RESOLVER,
  AUDIT_LOGGER,
  type IAgentResolver,
  type IAuditLogger,
  type IPolicyChecker,
  POLICY_CHECKER,
} from './policy-audit.port';

/**
 * PortsModule — binds the cross-module ports (see `policy-audit.port.ts`)
 * to Worker A's real services. No stand-in/default implementations:
 * the allowlist must never silently degrade to allow-all, and audit
 * writes must go through the sanitising `AuditService`.
 */
@Module({
  imports: [PolicyModule, AuditModule, AgentsModule],
  providers: [
    {
      provide: POLICY_CHECKER,
      useFactory: (policy: PolicyService): IPolicyChecker => policy,
      inject: [PolicyService],
    },
    {
      provide: AUDIT_LOGGER,
      useFactory: (audit: AuditService): IAuditLogger => ({
        log: (input) => audit.record(input).then(() => undefined),
        purgeExpired: (now, tenantId) => audit.purgeExpired(now, tenantId),
      }),
      inject: [AuditService],
    },
    {
      provide: AGENT_RESOLVER,
      useFactory: (agents: AgentsService): IAgentResolver => agents,
      inject: [AgentsService],
    },
  ],
  exports: [POLICY_CHECKER, AUDIT_LOGGER, AGENT_RESOLVER],
})
export class PortsModule {}
