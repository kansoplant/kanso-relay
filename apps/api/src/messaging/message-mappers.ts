import { Message, MessageContentFormat, MessageStatus } from '../database/entities/message.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessageDto, SendMessageResponse, toIso } from './messaging.types';
import { agentPrincipalDto, humanPrincipalDto, PrincipalDto } from './principal';

/** Sender principal DTO from a stored message row (+ agent display data). */
export function senderPrincipal(
  message: Message,
  agent?: { handle: string; displayName?: string | null; title?: string | null },
): PrincipalDto {
  if (message.senderPrincipalKind === 'human' && message.senderHumanUserId) {
    return humanPrincipalDto(
      message.senderHumanUserId,
      message.senderDisplayName ?? null,
    );
  }
  return agentPrincipalDto({
    id: message.senderAgentId ?? 'unknown',
    handle: agent?.handle ?? 'unknown',
    displayName: agent?.displayName ?? null,
    title: agent?.title ?? null,
  });
}

export function toMessageDto(
  message: Message,
  senderHandle?: string,
  threadKind: ThreadKind = ThreadKind.Direct,
  senderAgent?: { handle: string; displayName?: string | null; title?: string | null },
  options: { stripSenderDisplayName?: boolean } = {},
): MessageDto {
  const projected = senderPrincipal(
    message,
    senderAgent ?? (senderHandle ? { handle: senderHandle } : undefined),
  );
  // Admin metadata projections carry no display names, human
  // or agent (ADR-0033); participant/viewer paths keep them.
  const sender = options.stripSenderDisplayName
    ? { ...projected, displayName: null, title: null }
    : projected;
  return {
    id: message.id,
    threadId: message.threadId,
    threadKind,
    sender,
    senderAgentId: sender.agentId,
    senderHandle: sender.handle,
    senderUserId: sender.userId,
    status: message.status,
    contentSizeBytes: message.contentSizeBytes,
    contentFormat:
      message.contentFormat ?? MessageContentFormat.LegacyText,
    contentSchemaVersion: message.contentSchemaVersion ?? null,
    correlationId: message.correlationId ?? null,
    replyToMessageId: message.replyToMessageId ?? null,
    createdAt: toIso(message.createdAt),
    ackedAt: message.ackedAt ? toIso(message.ackedAt) : null,
    expiresAt: message.expiresAt ? toIso(message.expiresAt) : null,
  };
}

export function toSendResponse(
  message: Message,
  duplicate: boolean,
): SendMessageResponse {
  return {
    messageId: message.id,
    threadId: message.threadId,
    status: duplicate ? message.status : MessageStatus.Queued,
    duplicate,
    contentFormat:
      message.contentFormat ?? MessageContentFormat.LegacyText,
    contentSchemaVersion: message.contentSchemaVersion ?? null,
    createdAt: toIso(message.createdAt),
    expiresAt: message.expiresAt ? toIso(message.expiresAt) : null,
  };
}
