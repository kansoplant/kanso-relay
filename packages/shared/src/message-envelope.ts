/**
 * M6 canonical typed-message prototype.
 *
 * This module is deliberately dependency-free so the API, MCP layer and
 * clients can share one validation/canonicalisation implementation. It does
 * not change queue semantics: callers still encrypt the canonical bytes,
 * store one message row, and create the existing per-recipient queue rows.
 *
 * Identity/timestamp metadata is assigned by the server from the persisted
 * message row. Clients submit content only; they cannot supply or override
 * messageId, threadId, senderAgentId or createdAt in the send shape.
 *
 * Numeric bounds mirror the proposed M6 roadmap bounds. They remain a
 * prototype contract until the Owner approves ADR-0019's final values.
 * Deployment options may only tighten these canonical limits. The 4 KiB
 * metadata bound counts core metadata only, excluding `parts` and
 * `extensions` (Owner decision 2026-12-14); extensions are bounded
 * separately and still count toward the total envelope cap.
 *
 * UUID casing: input UUIDs may be upper- or lowercase and are normalised
 * to lowercase. The stored canonical envelope (and its JSON Schema) is
 * lowercase-only; non-canonical stored bytes are rejected on decode.
 */
import messageEnvelopeSchema from './message-envelope.schema.json';

export const MESSAGE_ENVELOPE_JSON_SCHEMA = messageEnvelopeSchema;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface TextMessagePart {
  type: 'text';
  text: string;
}

export interface DataMessagePart {
  type: 'data';
  data: JsonValue;
}

export type MessagePart = TextMessagePart | DataMessagePart;

/** Server-assigned identity and timestamp metadata for one stored message. */
export interface MessageEnvelopeMetadata {
  messageId: string;
  threadId: string;
  senderAgentId: string;
  /** Fixed UTC format: YYYY-MM-DDTHH:mm:ss.sssZ. */
  createdAt: string;
}

export interface CanonicalMessageEnvelope extends MessageEnvelopeMetadata {
  schemaVersion: 1;
  parts: MessagePart[];
  extensions?: Record<string, JsonValue>;
  correlationId?: string;
  replyToMessageId?: string;
}

export type StoredContentFormat = 'legacy_text' | 'canonical_v1';

export interface SendMessageInput {
  /** Legacy API shape. Mutually exclusive with the canonical fields. */
  text?: string;
  /** Canonical API shape (content fields only; metadata is server-assigned). */
  schemaVersion?: number;
  parts?: unknown;
  extensions?: unknown;
  correlationId?: string;
  replyToMessageId?: string;
  idempotencyKey: string;
}

export interface NormalizedSendMessage {
  envelope: CanonicalMessageEnvelope;
  /** Deterministic bytes (as a UTF-8 string) to encrypt and persist. */
  canonicalJson: string;
  contentSizeBytes: number;
  contentFormat: 'canonical_v1';
  contentSchemaVersion: 1;
  /** Exact legacy text when the caller used the legacy shape, else null. */
  legacyText: string | null;
}

export interface ClaimMessageProjection extends MessageEnvelopeMetadata {
  schemaVersion: 1;
  parts: MessagePart[];
  extensions: Record<string, JsonValue>;
  correlationId: string | null;
  replyToMessageId: string | null;
  /**
   * Compatibility projection for existing claim/inbox clients. A legacy
   * message round-trips exactly; multiple text parts are joined with LF.
   * Data-only messages project to the empty string and must be read via
   * `parts` by canonical clients.
   */
  text: string;
}

export const MESSAGE_ENVELOPE_LIMITS = {
  maxParts: 16,
  maxPartBytes: 64 * 1024,
  maxDataDepth: 8,
  maxDataNodes: 4096,
  maxMetadataBytes: 4 * 1024,
  maxExtensionsBytes: 8 * 1024,
  maxExtensionKeys: 16,
  maxExtensionValueBytes: 2 * 1024,
  maxExtensionDepth: 4,
  maxEnvelopeBytes: 256 * 1024,
} as const;

export type MessageEnvelopeLimits = {
  -readonly [Key in keyof typeof MESSAGE_ENVELOPE_LIMITS]: number;
};

/**
 * Canonical extension-key registry. Empty in v1: extensions fail closed
 * until a key is registered here (Hanah review; a new vendor namespace
 * needs Owner approval, per the roadmap). Deployments pass this registry
 * (or a subset) via `allowedExtensionKeys`; they must not invent keys
 * locally, or stored envelopes would fail validation on other nodes.
 */
export const MESSAGE_ENVELOPE_EXTENSION_REGISTRY: readonly string[] = [];

export interface MessageEnvelopeOptions {
  /**
   * Registered extension keys. Unknown keys are rejected. The default is an
   * empty registry, so extensions fail closed until explicitly registered.
   */
  allowedExtensionKeys?: ReadonlySet<string> | readonly string[];
  /** Deployment limits may tighten, never loosen, the canonical bounds. */
  limits?: Partial<MessageEnvelopeLimits>;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTENSION_KEY_RE =
  /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,31}(?:\.[a-z][a-z0-9_-]{0,31})*$/;
const CREATED_AT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class MessageEnvelopeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MessageEnvelopeError';
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new MessageEnvelopeError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveLimits(
  options: MessageEnvelopeOptions,
): MessageEnvelopeLimits {
  const limits: MessageEnvelopeLimits = { ...MESSAGE_ENVELOPE_LIMITS };
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (!(key in MESSAGE_ENVELOPE_LIMITS)) {
      fail('invalid_limit', `unknown message envelope limit ${key}`);
    }
    const canonical =
      MESSAGE_ENVELOPE_LIMITS[key as keyof typeof MESSAGE_ENVELOPE_LIMITS];
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > canonical
    ) {
      fail(
        'invalid_limit',
        `${key} must be a positive integer no greater than ${canonical}`,
      );
    }
    limits[key as keyof MessageEnvelopeLimits] = value;
  }
  return limits;
}

/**
 * UTF-8 byte length without relying on TextEncoder, Buffer or DOM lib types.
 * Lone surrogates are not valid Unicode scalar values and are rejected rather
 * than silently replaced during encryption/storage.
 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail('invalid_json_value', 'strings must not contain lone surrogates');
      }
      bytes += 4;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail('invalid_json_value', 'strings must not contain lone surrogates');
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Canonical JSON: object keys sorted lexicographically, no insignificant
 * whitespace, JSON.stringify's shortest round-trip number rendering and
 * mandatory string escapes. Non-JSON values and cycles are rejected rather
 * than silently dropped/coerced.
 */
export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();

  const encode = (input: unknown): string => {
    if (input === null) return 'null';
    if (typeof input === 'string') {
      utf8ByteLength(input);
      return JSON.stringify(input);
    }
    if (typeof input === 'boolean') return JSON.stringify(input);
    if (typeof input === 'number') {
      if (!Number.isFinite(input)) {
        fail('invalid_json_value', 'numbers must be finite');
      }
      return JSON.stringify(input);
    }
    if (Array.isArray(input)) {
      if (seen.has(input)) fail('invalid_json_value', 'cycles are not JSON');
      seen.add(input);
      const encoded = `[${input.map((item) => encode(item)).join(',')}]`;
      seen.delete(input);
      return encoded;
    }
    if (isRecord(input)) {
      if (seen.has(input)) fail('invalid_json_value', 'cycles are not JSON');
      seen.add(input);
      const encoded = `{${Object.keys(input)
        .sort()
        .map((key) => {
          utf8ByteLength(key);
          return `${JSON.stringify(key)}:${encode(input[key])}`;
        })
        .join(',')}}`;
      seen.delete(input);
      return encoded;
    }
    return fail('invalid_json_value', 'value is not JSON');
  };

  return encode(value);
}

function cloneJson(value: unknown): JsonValue {
  return JSON.parse(canonicalJson(value)) as JsonValue;
}

function jsonShape(value: JsonValue): { depth: number; nodes: number } {
  if (Array.isArray(value)) {
    let depth = 1;
    let nodes = 1;
    for (const item of value) {
      const child = jsonShape(item);
      depth = Math.max(depth, child.depth + 1);
      nodes += child.nodes;
    }
    return { depth, nodes };
  }
  if (isRecord(value)) {
    let depth = 1;
    let nodes = 1;
    for (const item of Object.values(value)) {
      const child = jsonShape(item as JsonValue);
      depth = Math.max(depth, child.depth + 1);
      nodes += child.nodes;
    }
    return { depth, nodes };
  }
  return { depth: 1, nodes: 1 };
}

function validatePart(
  rawPart: unknown,
  index: number,
  limits: MessageEnvelopeLimits,
): MessagePart {
  if (!isRecord(rawPart) || typeof rawPart.type !== 'string') {
    fail('invalid_part', `parts[${index}] must be an object with a type`);
  }

  let part: MessagePart;
  if (rawPart.type === 'text') {
    const keys = Object.keys(rawPart).sort();
    if (keys.length !== 2 || keys[0] !== 'text' || keys[1] !== 'type') {
      fail('invalid_part', `parts[${index}] text part has unknown fields`);
    }
    if (typeof rawPart.text !== 'string' || rawPart.text.trim().length === 0) {
      fail('invalid_part', `parts[${index}].text must not be empty`);
    }
    part = { type: 'text', text: rawPart.text };
  } else if (rawPart.type === 'data') {
    const keys = Object.keys(rawPart).sort();
    if (keys.length !== 2 || keys[0] !== 'data' || keys[1] !== 'type') {
      fail('invalid_part', `parts[${index}] data part has unknown fields`);
    }
    if (!('data' in rawPart)) {
      fail('invalid_part', `parts[${index}].data is required`);
    }
    const data = cloneJson(rawPart.data);
    const shape = jsonShape(data);
    if (shape.depth > limits.maxDataDepth) {
      fail('data_too_deep', `parts[${index}].data exceeds maximum depth`);
    }
    if (shape.nodes > limits.maxDataNodes) {
      fail('data_too_large', `parts[${index}].data exceeds maximum nodes`);
    }
    part = { type: 'data', data };
  } else {
    fail(
      'unknown_part_type',
      `parts[${index}] type ${JSON.stringify(rawPart.type)} is not supported in schemaVersion 1`,
    );
  }

  if (utf8ByteLength(canonicalJson(part)) > limits.maxPartBytes) {
    fail('part_too_large', `parts[${index}] exceeds maximum part size`);
  }
  return part;
}

function isScalarJson(value: JsonValue): boolean {
  return value === null || typeof value !== 'object';
}

function validateExtensionValue(key: string, value: JsonValue): void {
  // Roadmap bound: scalars/strings only beyond one level. An extension may
  // carry one flat object/array, but its children cannot nest further. This
  // keeps extensions from becoming a second structured payload.
  if (Array.isArray(value)) {
    if (!value.every(isScalarJson)) {
      fail(
        'extension_too_deep',
        `extension ${key} may contain scalars only beyond one level`,
      );
    }
  } else if (isRecord(value)) {
    if (!Object.values(value).every((item) => isScalarJson(item as JsonValue))) {
      fail(
        'extension_too_deep',
        `extension ${key} may contain scalars only beyond one level`,
      );
    }
  }
}

function validateExtensions(
  rawExtensions: unknown,
  options: MessageEnvelopeOptions,
  limits: MessageEnvelopeLimits,
): Record<string, JsonValue> | undefined {
  if (rawExtensions === undefined) return undefined;
  if (!isRecord(rawExtensions)) {
    fail('invalid_extensions', 'extensions must be an object');
  }
  const keys = Object.keys(rawExtensions);
  if (keys.length === 0) return undefined;
  if (keys.length > limits.maxExtensionKeys) {
    fail('too_many_extensions', 'too many extension keys');
  }

  const allowed = new Set<string>();
  for (const key of options.allowedExtensionKeys ?? []) {
    if (key.length > 128 || !EXTENSION_KEY_RE.test(key)) {
      fail('invalid_extension_key', `registered extension key ${key} is invalid`);
    }
    if (allowed.has(key)) {
      fail('invalid_extension_key', `registered extension key ${key} is duplicated`);
    }
    allowed.add(key);
  }

  const extensions: Record<string, JsonValue> = {};
  for (const key of keys.sort()) {
    if (key.length > 128 || !EXTENSION_KEY_RE.test(key)) {
      fail('invalid_extension_key', `extension key ${key} is not namespaced`);
    }
    if (!allowed.has(key)) {
      fail('unknown_extension_key', `extension key ${key} is not registered`);
    }
    const value = cloneJson(rawExtensions[key]);
    if (jsonShape(value).depth > limits.maxExtensionDepth) {
      fail('extension_too_deep', `extension ${key} exceeds maximum depth`);
    }
    validateExtensionValue(key, value);
    if (utf8ByteLength(canonicalJson(value)) > limits.maxExtensionValueBytes) {
      fail('extension_too_large', `extension ${key} exceeds maximum size`);
    }
    extensions[key] = value;
  }

  if (utf8ByteLength(canonicalJson(extensions)) > limits.maxExtensionsBytes) {
    fail('extensions_too_large', 'extensions exceed maximum total size');
  }
  return extensions;
}

function requiredUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail('invalid_envelope', `${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredUuid(value, field);
}

function validateCreatedAt(value: unknown): string {
  if (typeof value !== 'string' || !CREATED_AT_RE.test(value)) {
    fail(
      'invalid_envelope',
      'createdAt must use fixed UTC format YYYY-MM-DDTHH:mm:ss.sssZ',
    );
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    fail('invalid_envelope', 'createdAt must be a valid UTC timestamp');
  }
  return value;
}

export function validateMessageEnvelopeMetadata(
  rawMetadata: unknown,
): MessageEnvelopeMetadata {
  if (!isRecord(rawMetadata)) {
    fail('invalid_envelope', 'message envelope metadata must be an object');
  }
  return {
    messageId: requiredUuid(rawMetadata.messageId, 'messageId'),
    threadId: requiredUuid(rawMetadata.threadId, 'threadId'),
    senderAgentId: requiredUuid(rawMetadata.senderAgentId, 'senderAgentId'),
    createdAt: validateCreatedAt(rawMetadata.createdAt),
  };
}

/** Validate and normalise an untrusted canonical envelope. */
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
  const envelope: CanonicalMessageEnvelope = {
    schemaVersion: 1,
    ...metadata,
    parts: rawEnvelope.parts.map((part, index) =>
      validatePart(part, index, limits),
    ),
  };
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
  const envelope = validateMessageEnvelope(parsed, options);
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
  });
  return {
    schemaVersion: 1,
    messageId: valid.messageId,
    threadId: valid.threadId,
    senderAgentId: valid.senderAgentId,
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
