import { randomUUID } from 'node:crypto';
import { UnprocessableEntityException } from '@nestjs/common';
import { MAX_MESSAGE_BYTES, SendMessageInput } from '@kanso-relay/shared';
import { ValidationError } from '../common/errors';
import { normalizeCanonicalInput } from './canonical-message-input';
import { UUID_RE } from './messaging.types';

/**
 * Validate exactly-one-shape send input. Returns true for the legacy
 * text shape. Canonical content is validated with provisional
 * server metadata here (so invalid content is 422 before any
 * persistence/duplicate shortcut) and re-normalised with the real
 * row metadata at write time.
 */
export function validateSendInput(
  senderAgentId: string,
  threadId: string,
  input: SendMessageInput,
  senderHumanUserId?: string,
): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('send input must be an object', {
      envelopeCode: 'invalid_send_input',
    });
  }
  if (!input.idempotencyKey || !UUID_RE.test(input.idempotencyKey)) {
    throw new UnprocessableEntityException(
      'idempotencyKey is required and must be a UUID',
    );
  }
  const hasLegacyText = input.text !== undefined;
  const hasCanonical =
    input.schemaVersion !== undefined ||
    input.parts !== undefined ||
    input.extensions !== undefined ||
    input.correlationId !== undefined ||
    input.replyToMessageId !== undefined;
  if (hasLegacyText === hasCanonical) {
    throw new ValidationError(
      'send exactly one of legacy text or canonical schemaVersion/parts',
      { envelopeCode: 'invalid_send_input' },
    );
  }
  if (hasLegacyText) {
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      throw new UnprocessableEntityException('text must not be empty');
    }
    if (Buffer.byteLength(input.text, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new UnprocessableEntityException(
        `text exceeds ${MAX_MESSAGE_BYTES} bytes`,
      );
    }
    return true;
  }
  normalizeCanonical(input, {
    messageId: randomUUID(),
    threadId: UUID_RE.test(threadId) ? threadId : randomUUID(),
    senderAgentId: senderHumanUserId
      ? null
      : UUID_RE.test(senderAgentId)
        ? senderAgentId
        : randomUUID(),
    ...(senderHumanUserId
      ? { senderPrincipalKind: 'human' as const, senderHumanUserId }
      : {}),
    createdAt: new Date().toISOString(),
  });
  return false;
}

/** Shared canonicalise step; envelope errors become typed 422s. */
export function normalizeCanonical(
  input: SendMessageInput,
  metadata: {
    messageId: string;
    threadId: string;
    senderAgentId: string | null;
    senderPrincipalKind?: 'agent' | 'human';
    senderHumanUserId?: string;
    createdAt: string;
  },
) {
  // Keep the service boundary while the focused helper owns envelope details.
  return normalizeCanonicalInput(input, metadata);
}
