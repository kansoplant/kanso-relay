/**
 * Settings S2 agent/token store contract (M9 Settings, plan v0.4
 * §3 S2 + §5). Owner-only administration of agents and their
 * messaging tokens from a cookie session; the legacy `kr_`
 * scope=admin path (`/admin/*`) is untouched.
 *
 * Every store method re-reads the actor's membership inside its
 * transaction (role may have changed after the guard ran) and
 * scopes every query to the actor's organization — a row in
 * another tenant is indistinguishable from a missing row.
 * Mutations write their audit row FIRST inside the same
 * transaction (ES-16): an audit failure rolls the mutation back.
 * Token plaintext never reaches the store; only its SHA-256 hash
 * and public prefix do, and rows handed back carry no hash.
 */
import { HttpStatus } from '@nestjs/common';
import { InviteError } from './invite.types';

export interface SettingsAgentActor {
  organizationId: string;
  userId: string;
}

export type SettingsAgentStatus = 'active' | 'suspended';

export interface SettingsAgentRow {
  id: string;
  tenantId: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  status: SettingsAgentStatus;
  /** Tokens not revoked and not expired (either scope). A
   *  suspended agent's count is its temporarily locked codes:
   *  they exist but cannot authenticate until reactivation. */
  activeTokenCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface SettingsTokenRow {
  id: string;
  tenantId: string;
  agentId: string;
  tokenPrefix: string;
  /** Stored scope, shown for identification; Settings never issues/rotates admin. */
  scope: 'messaging' | 'admin';
  revokedAt: Date | null;
  rotatedAt: Date | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

export interface SettingsPage {
  limit: number;
  offset: number;
}

export interface SettingsAgentsStore {
  readonly kind: 'postgres' | 'memory';
  listAgents(
    actor: SettingsAgentActor, page: SettingsPage,
  ): Promise<{ rows: SettingsAgentRow[]; total: number }>;
  getAgent(
    actor: SettingsAgentActor, agentId: string,
  ): Promise<SettingsAgentRow | null>;
  /** Duplicate handle (globally unique) is a 409, tenant not disclosed. */
  createAgent(
    actor: SettingsAgentActor,
    input: { handle: string; displayName: string | null; title?: string | null },
  ): Promise<SettingsAgentRow>;
  /** Idempotent: already in `status` returns the row, no audit row. */
  setAgentStatus(
    actor: SettingsAgentActor, agentId: string,
    status: SettingsAgentStatus,
  ): Promise<SettingsAgentRow | null>;
  listTokens(
    actor: SettingsAgentActor, agentId: string, page: SettingsPage,
  ): Promise<{ rows: SettingsTokenRow[]; total: number } | null>;
  /** Always scope=messaging; the client never chooses a scope. */
  issueToken(
    actor: SettingsAgentActor, agentId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ): Promise<SettingsTokenRow | null>;
  /**
   * Rotate is messaging-only (plan v0.4: Settings UI v1 must not
   * issue admin-scope tokens, and rotating an admin token here
   * would do exactly that). An admin-scope token is rejected
   * with 403 `settings_admin_token_rotate_forbidden` before any
   * audit/mutation — rotate it through the legacy `/admin/*`
   * path instead; Settings may still revoke it. A messaging
   * rotate keeps the old token's expiry. Already-revoked is a
   * 409; concurrent rotates serialize on the token row so
   * exactly one wins.
   */
  rotateToken(
    actor: SettingsAgentActor, tokenId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ): Promise<{ created: SettingsTokenRow; rotatedId: string } | null>;
  /** Idempotent: already-revoked returns current state, no audit row. */
  revokeToken(
    actor: SettingsAgentActor, tokenId: string,
  ): Promise<SettingsTokenRow | null>;
}

/** Stable Owner-only denial for every Settings agent/token endpoint. */
export function settingsAgentsForbidden(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN, 'settings_agents_forbidden',
    'Only the Owner can manage agents and tokens in Settings',
  );
}

/**
 * Stable denial for rotating an admin-scope token in Settings:
 * the replacement would be a newly issued admin token, which
 * Settings v1 must never issue. No audit row, no mutation.
 */
export function settingsAdminTokenRotateForbidden(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN, 'settings_admin_token_rotate_forbidden',
    'Admin-scope tokens cannot be rotated in Settings; ' +
    'use the legacy admin path',
  );
}

export interface SettingsAuditInput {
  tenantId: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown>;
}

/** Audit record shape shared by both stores (metadata only, no secrets). */
export function settingsAudit(
  actor: SettingsAgentActor, action: string, targetType: string,
  targetId: string, metadata: Record<string, unknown>,
): SettingsAuditInput {
  return {
    tenantId: actor.organizationId,
    actor: `human:${actor.userId}`,
    action, targetType, targetId,
    metadata: { ...metadata, via: 'settings' },
  };
}
