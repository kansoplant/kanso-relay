import {
  MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
  MessageEnvelopeError,
  normalizeSendMessageInput,
  SendMessageInput,
} from '@kanso-relay/shared';
import { ValidationError } from '../common/errors';
import { DecisionError } from '../decisions/decision-errors';
import type { DecisionErrorCode } from '@kanso-relay/shared';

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
      // Decision-card failures keep their stable spec code as the
      // error code itself on every ingress path (REST/MCP/human).
      if (err.code.startsWith('decision_')) {
        throw new DecisionError(err.code as DecisionErrorCode, err.message);
      }
      throw new ValidationError(err.message, {
        envelopeCode: err.code,
      });
    }
    throw err;
  }
}
