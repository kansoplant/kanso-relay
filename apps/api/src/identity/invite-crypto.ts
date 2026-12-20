/**
 * Invite token + mail-outbox payload cryptography (Slice 2).
 *
 * Invite tokens: 32 random bytes, base64url. Only the SHA-256 hash
 * is stored on human_invites (hash-only, spec §5/§7) — the raw
 * token exists in memory at creation and inside the mail action
 * URL. The transactional outbox must be able to send that URL
 * after commit (and after a crash), and the raw token cannot be
 * recovered from its hash, so the outbox stores the action URL
 * AES-256-GCM-encrypted under IDENTITY_OUTBOX_KEY (64 hex chars,
 * env only, distinct from IDENTITY_SECRET and MASTER_KEY). The
 * ciphertext is wiped when the mail is sent, terminally failed,
 * or cancelled; it is never logged and never returned by the API.
 * In sink mode the worker decrypts, hands the URL to the sink
 * adapter, which discards it (records metadata only).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time compare of two hex hashes (defense in depth). */
export function tokenHashEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Action URL carries the token in the fragment: fragments are not
 * sent to servers, so the token stays out of access logs (spec §7).
 * The web accept page reads location.hash, then strips the token
 * from history (identity-api.ts `stripInviteTokenFromHistory`).
 */
export function inviteActionUrl(baseUrl: string, token: string): string {
  return `${baseUrl}/invite#token=${encodeURIComponent(token)}`;
}

const OUTBOX_KEY_RE = /^[0-9a-fA-F]{64}$/;

export function isValidOutboxKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && OUTBOX_KEY_RE.test(key);
}

function outboxKeyBuffer(keyHex: string): Buffer {
  if (!isValidOutboxKey(keyHex)) {
    throw new Error('IDENTITY_OUTBOX_KEY must be 64 hex characters');
  }
  return Buffer.from(keyHex, 'hex');
}

/**
 * Outbox keyring (Slice 4 secret lifecycle): payloads are encrypted
 * under the current key and carry its id (`v2.<keyId>.<iv>.<tag>.<ct>`)
 * so rotation is deploy-new-key + keep-old-in-previous until the
 * queue drains, never a flag day that strands pending mail. Legacy
 * `v1` payloads carry no id; they decrypt with the current key first,
 * then each previous key (GCM tag makes a wrong key fail closed).
 * Key ids are labels, not secrets; key material stays env-only.
 */
export interface OutboxKeyring {
  currentKeyId: string;
  currentKey: string;
  previousKeys: Readonly<Record<string, string>>;
}

export const OUTBOX_KEY_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const DEFAULT_OUTBOX_KEY_ID = 'outbox-v1';

export function isValidOutboxKeyId(id: string | null | undefined): boolean {
  return typeof id === 'string' && OUTBOX_KEY_ID_RE.test(id);
}

/** Validate a keyring; throws with env names only, never key values. */
export function assertOutboxKeyring(keyring: OutboxKeyring): void {
  if (!isValidOutboxKeyId(keyring.currentKeyId)) {
    throw new Error(
      'IDENTITY_OUTBOX_KEY_ID must match [a-z0-9][a-z0-9-]{0,31}');
  }
  if (!isValidOutboxKey(keyring.currentKey)) {
    throw new Error('IDENTITY_OUTBOX_KEY must be 64 hex characters');
  }
  const seen = new Map<string, string>([
    [keyring.currentKey.toLowerCase(), keyring.currentKeyId],
  ]);
  for (const [id, key] of Object.entries(keyring.previousKeys)) {
    if (!isValidOutboxKeyId(id) || !isValidOutboxKey(key)) {
      throw new Error(
        'IDENTITY_OUTBOX_PREVIOUS_KEYS must map key ids to 64 hex chars');
    }
    if (id === keyring.currentKeyId) {
      throw new Error(
        'IDENTITY_OUTBOX_PREVIOUS_KEYS must not reuse the current key id');
    }
    const dupe = seen.get(key.toLowerCase());
    if (dupe) {
      throw new Error(
        `outbox keys ${dupe} and ${id} share key material; rotate properly`);
    }
    seen.set(key.toLowerCase(), id);
  }
}

function asKeyring(key: string | OutboxKeyring): OutboxKeyring {
  return typeof key === 'string'
    ? { currentKeyId: DEFAULT_OUTBOX_KEY_ID, currentKey: key, previousKeys: {} }
    : key;
}

function encryptWith(keyHex: string, plaintext: string): string[] {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', outboxKeyBuffer(keyHex), iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  return [
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ];
}

function decryptWith(keyHex: string, parts: string[]): string {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    outboxKeyBuffer(keyHex),
    Buffer.from(parts[0], 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(parts[1], 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(parts[2], 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Encrypt under the keyring's current key as
 * `v2.<keyId>.<iv>.<tag>.<ciphertext>` (base64url parts). A bare hex
 * key keeps the legacy `v1` shape for pre-keyring callers/tests.
 */
export function encryptOutboxPayload(
  key: string | OutboxKeyring,
  plaintext: string,
): string {
  if (typeof key === 'string') {
    return ['v1', ...encryptWith(key, plaintext)].join('.');
  }
  assertOutboxKeyring(key);
  return ['v2', key.currentKeyId, ...encryptWith(key.currentKey, plaintext)]
    .join('.');
}

export function decryptOutboxPayload(
  key: string | OutboxKeyring,
  payload: string,
): string {
  const keyring = asKeyring(key);
  const parts = payload.split('.');
  if (parts[0] === 'v2' && parts.length === 5) {
    const keyHex = parts[1] === keyring.currentKeyId
      ? keyring.currentKey
      : keyring.previousKeys[parts[1]];
    if (!keyHex) {
      throw new Error(`outbox payload key ${parts[1]} is not configured`);
    }
    return decryptWith(keyHex, parts.slice(2));
  }
  if (parts[0] === 'v1' && parts.length === 4) {
    // No key id recorded: current first, then previous keys. Each
    // wrong key fails the GCM tag; only the right key can succeed.
    const candidates = [
      keyring.currentKey,
      ...Object.values(keyring.previousKeys),
    ];
    let lastError: unknown = null;
    for (const candidate of candidates) {
      try {
        return decryptWith(candidate, parts.slice(1));
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('outbox payload cannot be decrypted');
  }
  throw new Error('outbox payload format not recognized');
}

/** Key id a payload needs, or null for legacy v1 (rotation drain gate). */
export function outboxPayloadKeyId(payload: string): string | null {
  const parts = payload.split('.');
  return parts[0] === 'v2' && parts.length === 5 ? parts[1] : null;
}
