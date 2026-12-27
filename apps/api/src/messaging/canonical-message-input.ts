import {
  MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
  MessageEnvelopeError,
  normalizeSendMessageInput,
  SendMessageInput,
} from '@kanso-relay/shared';
import { ValidationError } from '../common/errors';

interface CanonicalMessageMetadata {
  messageId: string;
  threadId: string;
  senderAgentId: string | null;
  senderPrincipalKind?: 'agent' | 'human';
  senderHumanUserId?: string;
  createdAt: string;
}

export function normalizeCanonicalInput(
  input: SendMessageInput,
  metadata: CanonicalMessageMetadata,
) {
  try {
    return normalizeSendMessageInput(input, metadata, {
      allowedExtensionKeys: MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
    });
  } catch (err) {
    if (err instanceof MessageEnvelopeError) {
      throw new ValidationError(err.message, {
        envelopeCode: err.code,
      });
    }
    throw err;
  }
}
