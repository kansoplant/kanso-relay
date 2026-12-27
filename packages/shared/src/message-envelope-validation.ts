import {
  JsonValue,
  MESSAGE_ENVELOPE_LIMITS,
  MessageEnvelopeLimits,
  MessageEnvelopeMetadata,
  MessageEnvelopeOptions,
  MessagePart,
} from './message-envelope.types';

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EXTENSION_KEY_RE =
  /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,31}(?:\.[a-z][a-z0-9_-]{0,31})*$/;
export const CREATED_AT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class MessageEnvelopeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MessageEnvelopeError';
    this.code = code;
  }
}

export function fail(code: string, message: string): never {
  throw new MessageEnvelopeError(code, message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveLimits(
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

export function cloneJson(value: unknown): JsonValue {
  return JSON.parse(canonicalJson(value)) as JsonValue;
}

export function jsonShape(value: JsonValue): { depth: number; nodes: number } {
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

export function validatePart(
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
  } else if (rawPart.type === 'file' || rawPart.type === 'image') {
    const allowed = new Set([
      'type', 'assetId', 'filename', 'mimeType', 'sizeBytes', 'sha256',
      ...(rawPart.type === 'image' ? ['width', 'height'] : []),
    ]);
    if (Object.keys(rawPart).some((key) => !allowed.has(key))) {
      fail('invalid_part', `parts[${index}] ${rawPart.type} part has unknown fields`);
    }
    if (typeof rawPart.assetId !== 'string' || !UUID_RE.test(rawPart.assetId)) {
      fail('invalid_part', `parts[${index}].assetId must be a UUID`);
    }
    if (typeof rawPart.filename !== 'string' || !rawPart.filename.trim() || rawPart.filename.length > 255 || /[\0/\\]/.test(rawPart.filename)) {
      fail('invalid_part', `parts[${index}].filename is invalid`);
    }
    if (typeof rawPart.mimeType !== 'string' || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(rawPart.mimeType)) {
      fail('invalid_part', `parts[${index}].mimeType is invalid`);
    }
    if (!Number.isSafeInteger(rawPart.sizeBytes) || (rawPart.sizeBytes as number) < 1 || (rawPart.sizeBytes as number) > 50 * 1024 * 1024) {
      fail('invalid_part', `parts[${index}].sizeBytes is invalid`);
    }
    if (typeof rawPart.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(rawPart.sha256)) {
      fail('invalid_part', `parts[${index}].sha256 is invalid`);
    }
    const base = {
      assetId: rawPart.assetId.toLowerCase(),
      filename: rawPart.filename,
      mimeType: rawPart.mimeType.toLowerCase(),
      sizeBytes: rawPart.sizeBytes as number,
      sha256: rawPart.sha256.toLowerCase(),
    };
    if (rawPart.type === 'file') {
      part = { type: 'file', ...base };
    } else {
      if (!base.mimeType.startsWith('image/')) fail('invalid_part', `parts[${index}] image mimeType must be image/*`);
      const dims: { width?: number; height?: number } = {};
      for (const key of ['width', 'height'] as const) {
        if (rawPart[key] !== undefined) {
          if (!Number.isSafeInteger(rawPart[key]) || (rawPart[key] as number) < 1 || (rawPart[key] as number) > 100000) fail('invalid_part', `parts[${index}].${key} is invalid`);
          dims[key] = rawPart[key] as number;
        }
      }
      part = { type: 'image', ...base, ...dims };
    }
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

export function isScalarJson(value: JsonValue): boolean {
  return value === null || typeof value !== 'object';
}

export function validateExtensionValue(key: string, value: JsonValue): void {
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

export function validateExtensions(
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

export function requiredUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail('invalid_envelope', `${field} must be a UUID`);
  }
  return value.toLowerCase();
}

export function optionalUuid(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredUuid(value, field);
}

export function validateCreatedAt(value: unknown): string {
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
  const kind = rawMetadata.senderPrincipalKind;
  if (kind !== undefined && kind !== 'agent' && kind !== 'human') {
    fail('invalid_envelope', 'senderPrincipalKind must be agent or human');
  }
  const humanUserId = rawMetadata.senderHumanUserId;
  if (kind === 'human') {
    if (rawMetadata.senderAgentId !== null) {
      fail('invalid_envelope', 'human sender must have senderAgentId null');
    }
    if (typeof humanUserId !== 'string' || humanUserId.length === 0 ||
        humanUserId.length > 255) {
      fail('invalid_envelope', 'senderHumanUserId is required for a human sender');
    }
    return {
      messageId: requiredUuid(rawMetadata.messageId, 'messageId'),
      threadId: requiredUuid(rawMetadata.threadId, 'threadId'),
      senderAgentId: null,
      senderPrincipalKind: 'human',
      senderHumanUserId: humanUserId,
      createdAt: validateCreatedAt(rawMetadata.createdAt),
    };
  }
  if (humanUserId !== undefined) {
    fail('invalid_envelope', 'senderHumanUserId requires a human sender');
  }
  return {
    messageId: requiredUuid(rawMetadata.messageId, 'messageId'),
    threadId: requiredUuid(rawMetadata.threadId, 'threadId'),
    senderAgentId: requiredUuid(rawMetadata.senderAgentId, 'senderAgentId'),
    createdAt: validateCreatedAt(rawMetadata.createdAt),
  };
}

/** Validate and normalise an untrusted canonical envelope. */
