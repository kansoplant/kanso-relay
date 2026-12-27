import {
  ClaimMessageProjection,
  decodeStoredMessageContent,
  MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
  MessageEnvelopeError,
  projectClaimMessage,
} from '@kanso-relay/shared';
import {
  Message,
  MessageContentFormat,
} from '../database/entities/message.entity';

/**
 * Dual-read projection for decrypted stored content (M6).
 *
 * Canonical rows go through the shared envelope decoder, which
 * validates bounds/extensions and exact row-metadata agreement.
 * Legacy rows are projected directly: their plaintext may be up to
 * the historical 256 KiB hard cap, above the 64 KiB canonical
 * single-part bound, so wrapping them as a canonical envelope would
 * reject valid pre-M6 messages. The legacy projection keeps `text`
 * byte-for-byte and exposes one text part for canonical clients.
 *
 * Unknown/corrupt stored content throws `MessageEnvelopeError`;
 * callers turn that into a per-message `contentError` so one bad row
 * cannot poison a claim batch.
 */
export function projectStoredMessageContent(
  message: Message,
  plaintext: string,
): ClaimMessageProjection {
  const metadata = {
    messageId: message.id,
    threadId: message.threadId,
    senderAgentId: message.senderAgentId,
    ...(message.senderPrincipalKind === 'human' && message.senderHumanUserId
      ? {
          senderPrincipalKind: 'human' as const,
          senderHumanUserId: message.senderHumanUserId,
        }
      : {}),
    createdAt: new Date(message.createdAt).toISOString(),
  };
  const contentFormat =
    message.contentFormat ?? MessageContentFormat.LegacyText;
  if (contentFormat === MessageContentFormat.LegacyText) {
    return {
      schemaVersion: 1,
      ...metadata,
      parts: [{ type: 'text', text: plaintext }],
      extensions: {},
      correlationId: message.correlationId ?? null,
      replyToMessageId: message.replyToMessageId ?? null,
      text: plaintext,
    };
  }
  const envelope = decodeStoredMessageContent(
    contentFormat,
    plaintext,
    metadata,
    { allowedExtensionKeys: MESSAGE_ENVELOPE_EXTENSION_REGISTRY },
  );
  // Correlation/reply columns are queryable copies of envelope fields;
  // a mismatch means the row was tampered with outside the send path.
  if (
    (envelope.correlationId ?? null) !== (message.correlationId ?? null) ||
    (envelope.replyToMessageId ?? null) !==
      (message.replyToMessageId ?? null) ||
    message.contentSchemaVersion !== 1
  ) {
    throw new MessageEnvelopeError(
      'envelope_metadata_mismatch',
      'stored envelope metadata does not match the message row',
    );
  }
  return projectClaimMessage(envelope);
}
