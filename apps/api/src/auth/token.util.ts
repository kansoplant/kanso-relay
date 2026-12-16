/**
 * Token helpers — pure functions, no database, no framework.
 *
 * Token format (specification §3.2 FR-A1, ADR-0004): `kr_` + 32 random
 * bytes (hex). Only the SHA-256 hash is stored; the plaintext is shown
 * exactly once, at issuance/rotation. The public prefix (`kr_9f2c`,
 * first 7 chars) is the only part an admin ever sees after issuance —
 * it identifies a token for revocation without revealing it.
 */
import { randomBytes, createHash } from 'node:crypto';
import {
  AGENT_TOKEN_PREFIX,
  AGENT_TOKEN_PREFIX_LENGTH,
  AGENT_TOKEN_RANDOM_BYTES,
} from '@kanso-relay/shared';

/** Generate a new token plaintext: `kr_` + 32 random bytes (hex). */
export function generateAgentToken(): string {
  return AGENT_TOKEN_PREFIX + randomBytes(AGENT_TOKEN_RANDOM_BYTES).toString('hex');
}

/** Generate a separate, read-only viewer capability: `kv_` + 32 random bytes. */
export function generateViewerToken(): string {
  return `kv_${randomBytes(32).toString('hex')}`;
}

/** Public identifier of a viewer token; never sufficient to authenticate. */
export function viewerTokenPrefix(token: string): string {
  return token.slice(0, 10);
}

/** SHA-256 hex of a token plaintext — the only form ever stored. */
export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Public prefix of a token (`kr_9f2c`) — safe to show in admin UI/logs. */
export function agentTokenPrefix(token: string): string {
  return token.slice(0, AGENT_TOKEN_PREFIX_LENGTH);
}

/** Extract the token from an `Authorization: Bearer <token>` header value. */
export function extractBearerToken(
  authorizationHeader: string | undefined,
): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/.exec(authorizationHeader.trim());
  return match ? match[1].trim() : null;
}
