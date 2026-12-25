import { Message, MessageContentFormat, MessageStatus } from '../database/entities/message.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import { MessageDto, SendMessageResponse, toIso } from './messaging.types';

export function toMessageDto(
  message: Message,
  senderHandle?: string,
  threadKind: ThreadKind = ThreadKind.Direct,
): MessageDto {
  return {
    id: message.id,
    threadId: message.threadId,
    threadKind,
    senderAgentId: message.senderAgentId,
    senderHandle: senderHandle ?? 'unknown',
    status: message.status,
    contentSizeBytes: message.contentSizeBytes,
    contentFormat:
      message.contentFormat ?? MessageContentFormat.LegacyText,
    contentSchemaVersion: message.contentSchemaVersion ?? null,
    correlationId: message.correlationId ?? null,
    replyToMessageId: message.replyToMessageId ?? null,
    createdAt: toIso(message.createdAt),
    ackedAt: message.ackedAt ? toIso(message.ackedAt) : null,
    expiresAt: toIso(message.expiresAt),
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
    expiresAt: toIso(message.expiresAt),
  };
}
