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

/** Encrypt as `v1.<iv>.<tag>.<ciphertext>` (base64url parts). */
export function encryptOutboxPayload(keyHex: string, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', outboxKeyBuffer(keyHex), iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    'v1',
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function decryptOutboxPayload(keyHex: string, payload: string): string {
  const parts = payload.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('outbox payload format not recognized');
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    outboxKeyBuffer(keyHex),
    Buffer.from(parts[1], 'base64url'),
  );
  decipher.setAuthTag(Buffer.from(parts[2], 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(parts[3], 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
