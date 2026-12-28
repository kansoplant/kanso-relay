import { Logger } from '@nestjs/common';
import { IAuditLogger } from '../ports/policy-audit.port';

export interface MessagingAuditInput {
  tenantId: string;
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

export interface MessageSendAuditInput {
  tenantId: string;
  threadId: string;
  messageId: string;
  senderKind: 'agent' | 'human';
  senderAgentId: string | null;
  senderHandle: string | null;
  senderUserId: string | null;
  sizeBytes: number;
  format: string;
  assetIds: string[];
  recipientAgentCount: number;
  decisionId?: string;
}

/** Best-effort `message.send` audit; metadata only, no content. */
export async function auditMessageSend(
  audit: IAuditLogger,
  logger: Logger,
  input: MessageSendAuditInput,
): Promise<void> {
  await auditMessagingBestEffort(audit, logger, {
    actor: input.senderKind === 'agent'
      ? (input.senderHandle ?? 'system')
      : `human:${input.senderUserId}`,
    actorAgentId: input.senderAgentId,
    action: 'message.send',
    targetType: 'message',
    targetId: input.messageId,
    metadata: {
      threadId: input.threadId,
      senderKind: input.senderKind,
      sizeBytes: input.sizeBytes,
      format: input.format,
      assetIds: input.assetIds,
      recipientAgentCount: input.recipientAgentCount,
      ...(input.decisionId ? { decisionId: input.decisionId } : {}),
    },
    tenantId: input.tenantId,
  });
}
