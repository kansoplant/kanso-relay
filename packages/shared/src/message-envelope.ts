/**
 * M6 canonical typed-message prototype.
 *
 * This module is deliberately dependency-free so the API, MCP layer and
 * clients can share one validation/canonicalisation implementation. It does
 * not change queue semantics: callers still encrypt the canonical bytes,
 * store one message row, and create the existing per-recipient queue rows.
 *
 * Numeric bounds mirror the proposed M6 roadmap bounds. They remain a
 * prototype contract until the Owner approves ADR-0019's final values.
 */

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

export interface CanonicalMessageEnvelope {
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
  /** Canonical API shape (flattened envelope fields). */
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

export interface ClaimMessageProjection {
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

export interface MessageEnvelopeOptions {
  /**
   * Registered extension keys. Unknown keys are rejected. The default is an
   * empty registry, so extensions fail closed until explicitly registered.
   */
  allowedExtensionKeys?: ReadonlySet<string> | readonly string[];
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTENSION_KEY_RE = /^[a-z0-9][a-z0-9_-]*\.[a-z0-9][a-z0-9._-]*$/;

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

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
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
    if (typeof input === 'string' || typeof input === 'boolean') {
      return JSON.stringify(input);
    }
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
        .map((key) => `${JSON.stringify(key)}:${encode(input[key])}`)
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

function validatePart(rawPart: unknown, index: number): MessagePart {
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
    if (shape.depth > MESSAGE_ENVELOPE_LIMITS.maxDataDepth) {
      fail('data_too_deep', `parts[${index}].data exceeds maximum depth`);
    }
    if (shape.nodes > MESSAGE_ENVELOPE_LIMITS.maxDataNodes) {
      fail('data_too_large', `parts[${index}].data exceeds maximum nodes`);
    }
    part = { type: 'data', data };
  } else {
    fail(
      'unknown_part_type',
      `parts[${index}] type ${JSON.stringify(rawPart.type)} is not supported in schemaVersion 1`,
    );
  }

  if (
    utf8ByteLength(canonicalJson(part)) >
    MESSAGE_ENVELOPE_LIMITS.maxPartBytes
  ) {
    fail('part_too_large', `parts[${index}] exceeds maximum part size`);
  }
  return part;
}

function validateExtensions(
  rawExtensions: unknown,
  options: MessageEnvelopeOptions,
): Record<string, JsonValue> | undefined {
  if (rawExtensions === undefined) return undefined;
  if (!isRecord(rawExtensions)) {
    fail('invalid_extensions', 'extensions must be an object');
  }
  const keys = Object.keys(rawExtensions);
  if (keys.length > MESSAGE_ENVELOPE_LIMITS.maxExtensionKeys) {
    fail('too_many_extensions', 'too many extension keys');
  }
  const allowed = new Set(options.allowedExtensionKeys ?? []);
  const extensions: Record<string, JsonValue> = {};

  for (const key of keys.sort()) {
    if (!EXTENSION_KEY_RE.test(key)) {
      fail('invalid_extension_key', `extension key ${key} is not namespaced`);
    }
    if (!allowed.has(key)) {
      fail('unknown_extension_key', `extension key ${key} is not registered`);
    }
    const value = cloneJson(rawExtensions[key]);
    if (jsonShape(value).depth > MESSAGE_ENVELOPE_LIMITS.maxExtensionDepth) {
      fail('extension_too_deep', `extension ${key} exceeds maximum depth`);
    }
    if (
      utf8ByteLength(canonicalJson(value)) >
      MESSAGE_ENVELOPE_LIMITS.maxExtensionValueBytes
    ) {
      fail('extension_too_large', `extension ${key} exceeds maximum size`);
    }
    extensions[key] = value;
  }

  if (
    utf8ByteLength(canonicalJson(extensions)) >
    MESSAGE_ENVELOPE_LIMITS.maxExtensionsBytes
  ) {
    fail('extensions_too_large', 'extensions exceed maximum total size');
  }
  return extensions;
}

function optionalUuid(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail('invalid_envelope', `${field} must be a UUID`);
  }
  return value.toLowerCase();
}

/** Validate and normalise an untrusted canonical envelope. */
export function validateMessageEnvelope(
  rawEnvelope: unknown,
  options: MessageEnvelopeOptions = {},
): CanonicalMessageEnvelope {
  if (!isRecord(rawEnvelope)) {
    fail('invalid_envelope', 'message envelope must be an object');
  }
  const allowedFields = new Set([
    'schemaVersion',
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
  if (rawEnvelope.parts.length > MESSAGE_ENVELOPE_LIMITS.maxParts) {
    fail('too_many_parts', 'too many message parts');
  }

  const envelope: CanonicalMessageEnvelope = {
    schemaVersion: 1,
    parts: rawEnvelope.parts.map((part, index) => validatePart(part, index)),
  };
  const extensions = validateExtensions(rawEnvelope.extensions, options);
  if (extensions !== undefined) envelope.extensions = extensions;
  const correlationId = optionalUuid(
    rawEnvelope.correlationId,
    'correlationId',
  );
  if (correlationId !== undefined) envelope.correlationId = correlationId;
  const replyToMessageId = optionalUuid(
    rawEnvelope.replyToMessageId,
    'replyToMessageId',
  );
  if (replyToMessageId !== undefined) {
    envelope.replyToMessageId = replyToMessageId;
  }

  const metadata: Record<string, unknown> = { schemaVersion: 1 };
  if (envelope.correlationId) metadata.correlationId = envelope.correlationId;
  if (envelope.replyToMessageId) {
    metadata.replyToMessageId = envelope.replyToMessageId;
  }
  if (
    utf8ByteLength(canonicalJson(metadata)) >
    MESSAGE_ENVELOPE_LIMITS.maxMetadataBytes
  ) {
    fail('metadata_too_large', 'envelope metadata exceeds maximum size');
  }
  if (
    utf8ByteLength(canonicalJson(envelope)) >
    MESSAGE_ENVELOPE_LIMITS.maxEnvelopeBytes
  ) {
    fail('envelope_too_large', 'message envelope exceeds maximum size');
  }
  return envelope;
}

/**
 * Normalise the send API's legacy and canonical shapes into the one stored
 * canonical form. Exactly one shape is accepted; mixing them is a 422-class
 * validation error at the API layer, never a silent precedence rule.
 */
export function normalizeSendMessageInput(
  input: SendMessageInput,
  options: MessageEnvelopeOptions = {},
): NormalizedSendMessage {
  if (!input || typeof input !== 'object') {
    fail('invalid_send_input', 'send input must be an object');
  }
  if (!UUID_RE.test(input.idempotencyKey ?? '')) {
    fail('invalid_idempotency_key', 'idempotencyKey is required and must be a UUID');
  }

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
      { schemaVersion: 1, parts: [{ type: 'text', text: input.text }] },
      options,
    );
  } else {
    envelope = validateMessageEnvelope(
      {
        schemaVersion: input.schemaVersion,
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
 * Existing rows are `legacy_text`; their plaintext is wrapped in memory and
 * never rewritten merely to read/claim them.
 */
export function decodeStoredMessageContent(
  contentFormat: StoredContentFormat | string,
  plaintext: string,
  options: MessageEnvelopeOptions = {},
): CanonicalMessageEnvelope {
  if (contentFormat === 'legacy_text') {
    return validateMessageEnvelope(
      { schemaVersion: 1, parts: [{ type: 'text', text: plaintext }] },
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
  return validateMessageEnvelope(parsed, options);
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
