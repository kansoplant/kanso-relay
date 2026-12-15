import { ConflictException, Logger } from '@nestjs/common';
import { IAuditLogger } from '../ports/policy-audit.port';

export function readCanonicalWritesEnabled(logger: Logger): boolean {
  const setting = process.env.CANONICAL_WRITES_ENABLED;
  if (setting !== undefined && setting !== 'true' && setting !== 'false') {
    throw new Error('CANONICAL_WRITES_ENABLED must be exactly true or false');
  }
  const enabled = setting === 'true';
  logger.log(`canonical_write_gate=${enabled ? 'enabled' : 'disabled'}`);
  return enabled;
}

export async function assertCanonicalWriteAllowed(
  enabled: boolean,
  isLegacy: boolean,
  senderAgentId: string,
  threadId: string,
  audit: IAuditLogger,
  logger: Logger,
): Promise<void> {
  if (isLegacy || enabled) return;
  try {
    await audit.log({
      actor: senderAgentId,
      actorAgentId: senderAgentId,
      action: 'message.canonical_write_blocked',
      targetType: 'thread',
      targetId: threadId,
      metadata: { reason: 'feature_disabled', contentFormat: 'canonical_v1' },
    });
  } catch (err) {
    logger.warn(
      `Audit log failed for message.canonical_write_blocked: ${(err as Error).message}`,
    );
  }
  throw new ConflictException('Canonical message writes are disabled');
}
