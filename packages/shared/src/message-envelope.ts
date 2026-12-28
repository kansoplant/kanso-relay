import {
  CanonicalMessageEnvelope,
  ClaimMessageProjection,
  MessageEnvelopeMetadata,
  MessageEnvelopeOptions,
  NormalizedSendMessage,
  SendMessageInput,
  StoredContentFormat,
  TextMessagePart,
} from './message-envelope.types';
import {
  canonicalJson,
  fail,
  isRecord,
  optionalUuid,
  resolveLimits,
  utf8ByteLength,
  validateExtensions,
  validateMessageEnvelopeMetadata,
  validatePart,
  UUID_RE,
} from './message-envelope-validation';
import { validateDecisionParts } from './decision-card-validation';

export * from './message-envelope.types';
export * from './decision-card';
export * from './decision-card-validation';
export {
  MessageEnvelopeError,
  canonicalJson,
  utf8ByteLength,
  validateMessageEnvelopeMetadata,
} from './message-envelope-validation';

export function validateMessageEnvelope(
  rawEnvelope: unknown,
  options: MessageEnvelopeOptions = {},
): CanonicalMessageEnvelope {
  const limits = resolveLimits(options);
  if (!isRecord(rawEnvelope)) {
    fail('invalid_envelope', 'message envelope must be an object');
  }
  const allowedFields = new Set([
    'schemaVersion',
    'messageId',
    'threadId',
    'senderAgentId',
    'senderPrincipalKind',
    'senderHumanUserId',
    'createdAt',
    'parts',
    'extensions',
    'correlationId',
    'replyToMessageId',
  ]);
  for (const key of Object.keys(rawEnvelope)) {
    if (!allowedFields.has(key)) {
      fail('invalid_envelope', `unknown envelope field ${key}`);
    }
  }
  if (rawEnvelope.schemaVersion !== 1) {
    fail(
      'unknown_schema_version',
      `schemaVersion ${JSON.stringify(rawEnvelope.schemaVersion)} is not supported`,
    );
  }
  if (!Array.isArray(rawEnvelope.parts) || rawEnvelope.parts.length === 0) {
    fail('invalid_envelope', 'parts must contain at least one part');
  }
  if (rawEnvelope.parts.length > limits.maxParts) {
    fail('too_many_parts', 'too many message parts');
  }

  const metadata = validateMessageEnvelopeMetadata(rawEnvelope);
  const assetCount = rawEnvelope.parts.filter(
    (part) => isRecord(part) && (part.type === 'file' || part.type === 'image'),
  ).length;
  if (assetCount > limits.maxAssetParts) {
    fail('too_many_assets', 'too many asset parts');
  }
  const envelope: CanonicalMessageEnvelope = {
    schemaVersion: 1,
    ...metadata,
    parts: rawEnvelope.parts.map((part, index) =>
      validatePart(part, index, limits),
    ),
  };
  // Decision-card gate (spec §4.8): one card per message, structural
  // limits, and no client-authored decision_response on any send path.
  validateDecisionParts(envelope.parts, new Date(metadata.createdAt), {
    allowResponse: options.allowDecisionResponse === true,
  });
  const extensions = validateExtensions(rawEnvelope.extensions, options, limits);
  if (extensions !== undefined) envelope.extensions = extensions;
  const correlationId = optionalUuid(rawEnvelope.correlationId, 'correlationId');
  if (correlationId !== undefined) envelope.correlationId = correlationId;
  const replyToMessageId = optionalUuid(
    rawEnvelope.replyToMessageId,
    'replyToMessageId',
  );
  if (replyToMessageId !== undefined) {
    if (replyToMessageId === metadata.messageId) {
      fail('invalid_envelope', 'replyToMessageId must not equal messageId');
    }
    envelope.replyToMessageId = replyToMessageId;
  }

  // Metadata bound excludes parts and extensions; extensions have their own
  // total/per-value bounds below. Counting extensions here as well would make
  // the separate 8 KiB extensions bound unreachable under a 4 KiB cap.
  const metadataForBound: Record<string, unknown> = {
    schemaVersion: 1,
    ...metadata,
  };
  if (envelope.correlationId) {
    metadataForBound.correlationId = envelope.correlationId;
  }
  if (envelope.replyToMessageId) {
    metadataForBound.replyToMessageId = envelope.replyToMessageId;
  }
  if (utf8ByteLength(canonicalJson(metadataForBound)) > limits.maxMetadataBytes) {
    fail('metadata_too_large', 'envelope metadata exceeds maximum size');
  }
  if (utf8ByteLength(canonicalJson(envelope)) > limits.maxEnvelopeBytes) {
    fail('envelope_too_large', 'message envelope exceeds maximum size');
  }
  return envelope;
}

/**
 * Normalise the send API's legacy and canonical shapes into the one stored
 * canonical form. Exactly one shape is accepted; mixing them is a 422-class
 * validation error at the API layer, never a silent precedence rule.
 * `metadata` must come from the server/persisted row, never from the client.
 */
export function normalizeSendMessageInput(
  input: SendMessageInput,
  metadata: MessageEnvelopeMetadata,
  options: MessageEnvelopeOptions = {},
): NormalizedSendMessage {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('invalid_send_input', 'send input must be an object');
  }
  const allowedInputFields = new Set([
    'text',
    'schemaVersion',
    'parts',
    'extensions',
    'correlationId',
    'replyToMessageId',
    'idempotencyKey',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowedInputFields.has(key)) {
      fail('invalid_send_input', `unknown send field ${key}`);
    }
  }
  if (!UUID_RE.test(input.idempotencyKey ?? '')) {
    fail('invalid_idempotency_key', 'idempotencyKey is required and must be a UUID');
  }
  const validMetadata = validateMessageEnvelopeMetadata(metadata);

  const hasLegacyText = input.text !== undefined;
  const hasCanonical =
    input.schemaVersion !== undefined ||
    input.parts !== undefined ||
    input.extensions !== undefined ||
    input.correlationId !== undefined ||
    input.replyToMessageId !== undefined;
  if (hasLegacyText === hasCanonical) {
    fail(
      'invalid_send_input',
      'send exactly one of legacy text or canonical schemaVersion/parts',
    );
  }

  let envelope: CanonicalMessageEnvelope;
  let legacyText: string | null = null;
  if (hasLegacyText) {
    if (typeof input.text !== 'string' || input.text.trim().length === 0) {
      fail('invalid_send_input', 'text must not be empty');
    }
    legacyText = input.text;
    envelope = validateMessageEnvelope(
      {
        schemaVersion: 1,
        ...validMetadata,
        parts: [{ type: 'text', text: input.text }],
      },
      options,
    );
  } else {
    envelope = validateMessageEnvelope(
      {
        schemaVersion: input.schemaVersion,
        ...validMetadata,
        parts: input.parts,
        extensions: input.extensions,
        correlationId: input.correlationId,
        replyToMessageId: input.replyToMessageId,
      },
      options,
    );
  }

  const canonical = canonicalJson(envelope);
  return {
    envelope,
    canonicalJson: canonical,
    contentSizeBytes: utf8ByteLength(canonical),
    contentFormat: 'canonical_v1',
    contentSchemaVersion: 1,
    legacyText,
  };
}

/**
 * Decode decrypted stored plaintext according to the row's content format.
 * Existing rows are `legacy_text`; their plaintext is wrapped in memory with
 * row metadata and never rewritten merely to read/claim them. Canonical rows
 * must agree exactly with row metadata, so ciphertext cannot be transplanted
 * into another message/thread/sender row unnoticed by this layer.
 */
export function decodeStoredMessageContent(
  contentFormat: StoredContentFormat | string,
  plaintext: string,
  metadata: MessageEnvelopeMetadata,
  options: MessageEnvelopeOptions = {},
): CanonicalMessageEnvelope {
  const validMetadata = validateMessageEnvelopeMetadata(metadata);
  if (contentFormat === 'legacy_text') {
    return validateMessageEnvelope(
      {
        schemaVersion: 1,
        ...validMetadata,
        parts: [{ type: 'text', text: plaintext }],
      },
      options,
    );
  }
  if (contentFormat !== 'canonical_v1') {
    fail(
      'unknown_content_format',
      `content format ${JSON.stringify(contentFormat)} is not supported`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    fail('invalid_stored_envelope', 'stored canonical envelope is not JSON');
  }
  const envelope = validateMessageEnvelope(parsed, {
    ...options,
    allowDecisionResponse: true,
  });
  if (canonicalJson(envelope) !== plaintext) {
    fail(
      'invalid_stored_envelope',
      'stored canonical envelope is not in canonical form',
    );
  }
  if (
    envelope.messageId !== validMetadata.messageId ||
    envelope.threadId !== validMetadata.threadId ||
    envelope.senderAgentId !== validMetadata.senderAgentId ||
    (envelope.senderPrincipalKind ?? 'agent') !==
      (validMetadata.senderPrincipalKind ?? 'agent') ||
    (envelope.senderHumanUserId ?? null) !==
      (validMetadata.senderHumanUserId ?? null) ||
    envelope.createdAt !== validMetadata.createdAt
  ) {
    fail(
      'envelope_metadata_mismatch',
      'stored envelope metadata does not match the message row',
    );
  }
  return envelope;
}

/** Project a canonical envelope into the additive claim/inbox response. */
export function projectClaimMessage(
  envelope: CanonicalMessageEnvelope,
): ClaimMessageProjection {
  const valid = validateMessageEnvelope(envelope, {
    allowedExtensionKeys: Object.keys(envelope.extensions ?? {}),
    allowDecisionResponse: true,
  });
  return {
    schemaVersion: 1,
    messageId: valid.messageId,
    threadId: valid.threadId,
    senderAgentId: valid.senderAgentId,
    ...(valid.senderPrincipalKind
      ? {
          senderPrincipalKind: valid.senderPrincipalKind,
          senderHumanUserId: valid.senderHumanUserId,
        }
      : {}),
    createdAt: valid.createdAt,
    parts: valid.parts,
    extensions: valid.extensions ?? {},
    correlationId: valid.correlationId ?? null,
    replyToMessageId: valid.replyToMessageId ?? null,
    text: valid.parts
      .filter((part): part is TextMessagePart => part.type === 'text')
      .map((part) => part.text)
      .join('\n'),
  };
}
