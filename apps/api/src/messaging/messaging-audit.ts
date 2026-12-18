import { Logger } from '@nestjs/common';
import { IAuditLogger } from '../ports/policy-audit.port';

export interface MessagingAuditInput {
  tenantId?: string;
  actor: string;
  actorAgentId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Audit must never break messaging: log best-effort, warn on failure. */
export async function auditMessagingBestEffort(
  audit: IAuditLogger,
  logger: Logger,
  input: MessagingAuditInput,
): Promise<void> {
  try {
    await audit.log(input);
  } catch (err) {
    logger.warn(
      `Audit log failed for ${input.action}: ${(err as Error).message}`,
    );
  }
}
