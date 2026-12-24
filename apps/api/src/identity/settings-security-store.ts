/**
 * Settings S3a/S3b store contract (M9 Settings, plan v0.4 §3
 * S3a/S3b + §5): directional allowlist (Owner-only), audit log
 * read (Owner + Admin) and the read-only system-security status,
 * all from a cookie session. The legacy `kr_` scope=admin path
 * (`/admin/*`) is untouched.
 *
 * Allowlist semantics are default-open (ADR-0009): a sender with
 * no rows may message every active agent; the first row closes
 * the list to exactly the named recipients, and removing the
 * last row widens access back to everyone — never narrows it.
 *
 * Every store method re-reads the actor's membership inside its
 * transaction (role may have changed after the guard ran) and
 * scopes every query to the actor's organization — a row in
 * another tenant is indistinguishable from a missing row.
 * Mutations write their audit row FIRST inside the same
 * transaction (ES-16): an audit failure rolls the mutation back.
 * Audit rows handed back carry no metadata and no content.
 */
import { HttpStatus } from '@nestjs/common';
import type { OrganizationRole } from './identity.types';
import { InviteError } from './invite.types';
import type {
  SettingsAgentActor, SettingsPage,
} from './settings-agents-store';

export type SettingsActor = SettingsAgentActor;
export type { SettingsPage };

export interface SettingsAllowlistRow {
  id: string;
  tenantId: string;
  senderAgentId: string;
  senderHandle: string;
  recipientAgentId: string;
  recipientHandle: string;
  /** Rows this sender has in total; 1 = removing widens to all. */
  senderEntryCount: number;
  createdAt: Date;
}

/** Exact per-sender row count across the whole tenant. */
export interface SettingsAllowlistSenderCount {
  senderAgentId: string;
  senderEntryCount: number;
}

/** Exact-match allowlist filters; both together check one pair. */
export interface SettingsAllowlistFilter {
  senderAgentId?: string;
  recipientAgentId?: string;
}

export interface SettingsAuditRow {
  id: string;
  tenantId: string;
  /** Agent handle, `human:<userId>`, `admin` or `system`. */
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  createdAt: Date;
}

/**
 * Exact-match filters only; no keyword search in v1 (plan S3a).
 * The time range is half-open [from, to): `from` is inclusive
 * (created_at >= from) and `to` is EXCLUSIVE (created_at < to)
 * in both stores (visual S3, plan v0.6 mục 4). Clients send the
 * next local day start as `to`; a row exactly at `to` belongs to
 * the next day, never to the filtered range.
 */
export interface SettingsAuditFilters {
  actor?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  from?: Date;
  to?: Date;
}

export interface SettingsSecurityStore {
  readonly kind: 'postgres' | 'memory';
  /** Membership re-read; throws the role's stable 403 when denied. */
  assertRole(
    actor: SettingsActor, roles: readonly OrganizationRole[],
    forbidden: () => InviteError,
  ): Promise<void>;
  /**
   * One stable page (createdAt + id) plus `senderCounts`: the
   * exact count for every sender in the tenant, independent of
   * the page and of the filter — a sender absent from
   * `senderCounts` has zero rows (default-open), never "unknown
   * because its rows are on another page". Filtering by both
   * sender and recipient is the exact duplicate-pair check.
   */
  listAllowlist(
    actor: SettingsActor, filter: SettingsAllowlistFilter,
    page: SettingsPage,
  ): Promise<{
    rows: SettingsAllowlistRow[]; total: number;
    senderCounts: SettingsAllowlistSenderCount[];
  }>;
  /**
   * Duplicate pair is a 409; sender/recipient outside the tenant
   * is a 404 (existence in another tenant is never disclosed).
   */
  addAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ): Promise<SettingsAllowlistRow>;
  /**
   * Idempotent: a missing pair returns `removed: false` and
   * writes no audit row. `senderEntryCount` is the count left
   * after the removal (0 = sender is default-open again).
   */
  removeAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ): Promise<{ removed: boolean; senderEntryCount: number }>;
  /** Newest first, stable tie-breaker createdAt + id (plan S3a). */
  listAudit(
    actor: SettingsActor, filters: SettingsAuditFilters,
    page: SettingsPage,
  ): Promise<{ rows: SettingsAuditRow[]; total: number }>;
}

/** Stable Owner-only denial for allowlist endpoints. */
export function settingsAllowlistForbidden(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN, 'settings_allowlist_forbidden',
    'Only the Owner can view or change the allowlist in Settings',
  );
}

/** Stable denial for audit endpoints (Owner + Admin may read). */
export function settingsAuditForbidden(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN, 'settings_audit_forbidden',
    'Only the Owner and Admins can read the audit log in Settings',
  );
}

/** Stable Owner-only denial for the system-security status. */
export function settingsSecurityForbidden(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN, 'settings_security_forbidden',
    'Only the Owner can view system security status in Settings',
  );
}
