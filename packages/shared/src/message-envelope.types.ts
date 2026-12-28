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

export interface AssetMessagePartBase {
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface FileMessagePart extends AssetMessagePartBase {
  type: 'file';
}

export interface ImageMessagePart extends AssetMessagePartBase {
  type: 'image';
  width?: number;
  height?: number;
}

export type AssetMessagePart = FileMessagePart | ImageMessagePart;
export type MessagePart =
  | TextMessagePart
  | DataMessagePart
  | AssetMessagePart;

/** Server-assigned identity and timestamp metadata for one stored message. */
export interface MessageEnvelopeMetadata {
  messageId: string;
  threadId: string;
  /**
   * Legacy agent sender. Agent envelopes keep exactly this field (no
   * principal fields) so deployed adapters keep reading them; human
   * envelopes carry `senderAgentId: null` plus the two fields below.
   */
  senderAgentId: string | null;
  senderPrincipalKind?: 'agent' | 'human';
  senderHumanUserId?: string;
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
  maxAssetParts: 10,
} as const;

export type MessageEnvelopeLimits = {
  -readonly [Key in keyof typeof MESSAGE_ENVELOPE_LIMITS]: number;
};

/**
 * Canonical extension-key registry. Extensions fail closed until a key is
 * registered here (a new vendor namespace needs Owner approval, per the
 * roadmap). `kanso.routing` carries flat client-routing metadata
 * ({origin_chat_id, task_id, report_kind}) so receivers can route reports
 * deterministically; Relay stores/forwards it without interpreting it.
 * Deployments pass this registry
 * (or a subset) via `allowedExtensionKeys`; they must not invent keys
 * locally, or stored envelopes would fail validation on other nodes.
 */
export const MESSAGE_ENVELOPE_EXTENSION_REGISTRY: readonly string[] = ['kanso.routing'];

export interface MessageEnvelopeOptions {
  /**
   * Registered extension keys. Unknown keys are rejected. The default is an
   * empty registry, so extensions fail closed until explicitly registered.
   */
  allowedExtensionKeys?: ReadonlySet<string> | readonly string[];
  /** Deployment limits may tighten, never loosen, the canonical bounds. */
  limits?: Partial<MessageEnvelopeLimits>;
  /**
   * Stored server-created envelopes only: permit a `decision_response`
   * part when decoding/projecting. Send paths must never set this —
   * a client-submitted response is `decision_response_forbidden`.
   */
  allowDecisionResponse?: boolean;
}
