import { Logger } from '@nestjs/common';
import { IAuditLogger } from '../ports/policy-audit.port';

export interface QueueAuditInput {
  tenantId: string;
  actor: string;
  actorAgentId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export async function auditQueueBestEffort(
  audit: IAuditLogger,
  logger: Logger,
  input: QueueAuditInput,
): Promise<void> {
  try {
    await audit.log(input);
  } catch (err) {
    logger.warn(
      `Audit log failed for ${input.action}: ${(err as Error).message}`,
    );
  }
}
