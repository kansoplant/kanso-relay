/**
 * Settings S3a/S3b client (cookie session): allowlist
 * (Owner-only), audit log read (Owner + Admin) and read-only
 * system-security status (Owner-only). The client never sends
 * tenant/role; there is deliberately no kv_ fallback mutation
 * call — status is read-only in this slice (plan S3b).
 */
import type { RelayApiClient } from './api';
import type { SettingsPage } from './settings-agents-api';

export interface SettingsAllowlistEntry {
  id: string;
  senderAgentId: string;
  senderHandle: string;
  recipientAgentId: string;
  recipientHandle: string;
  senderEntryCount: number;
  /** Removing this row widens the sender back to everyone. */
  isLastForSender: boolean;
  createdAt: string;
}

/** Exact per-sender row count across the whole tenant. */
export interface SettingsAllowlistSenderCount {
  senderAgentId: string;
  senderEntryCount: number;
}

/**
 * One allowlist page plus `senderCounts`: exact counts for
 * every sender in the tenant, independent of the loaded page —
 * a sender absent from `senderCounts` has zero rows
 * (default-open), even when the page is full of other senders.
 */
export interface SettingsAllowlistPage
  extends SettingsPage<SettingsAllowlistEntry> {
  senderCounts: SettingsAllowlistSenderCount[];
}

export interface SettingsAuditEntry {
  id: string;
  createdAt: string;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
}

export interface SettingsAuditFilters {
  actor?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export type ViewerFallbackState =
  | 'enabled' | 'disabled' | 'temporarily-reenabled';

export interface SystemSecurityStatus {
  sessionPolicy: {
    rememberDeviceDays: number;
    totpRequiredRoles: Array<'owner' | 'admin'>;
    idleLockMinutes: number;
    sensitiveConfirmationMinutes: number;
  };
  viewerFallback: {
    enabled: boolean;
    state: ViewerFallbackState;
    reenableUntil: string | null;
    readOnly: true;
  };
}

export interface SettingsSecurityApi {
  listSettingsAllowlist(page?: {
    senderAgentId?: string; recipientAgentId?: string;
    limit?: number; offset?: number;
  }): Promise<SettingsAllowlistPage>;
  addSettingsAllowlist(body: {
    senderAgentId: string; recipientAgentId: string;
  }): Promise<SettingsAllowlistEntry>;
  removeSettingsAllowlist(
    senderAgentId: string, recipientAgentId: string,
  ): Promise<{ removed: boolean; senderEntryCount: number }>;
  listSettingsAudit(
    filters?: SettingsAuditFilters,
  ): Promise<SettingsPage<SettingsAuditEntry>>;
  getSystemSecurity(): Promise<SystemSecurityStatus>;
}

const enc = encodeURIComponent;
const BASE = '/identity/settings';

export function createSettingsSecurityApi(
  client: RelayApiClient,
): SettingsSecurityApi {
  const call = <T>(path: string, init: RequestInit = {}) =>
    client.request<T>(path, { credentials: 'include', ...init });
  return {
    listSettingsAllowlist: (page) => {
      const params = new URLSearchParams();
      if (page?.senderAgentId) {
        params.set('senderAgentId', page.senderAgentId);
      }
      if (page?.recipientAgentId) {
        params.set('recipientAgentId', page.recipientAgentId);
      }
      params.set('limit', String(page?.limit ?? 50));
      params.set('offset', String(page?.offset ?? 0));
      return call(`${BASE}/allowlist?${params.toString()}`);
    },
    addSettingsAllowlist: (body) => call(`${BASE}/allowlist`, {
      method: 'POST', body: JSON.stringify(body),
    }),
    removeSettingsAllowlist: (senderAgentId, recipientAgentId) =>
      call(
        `${BASE}/allowlist/${enc(senderAgentId)}/${enc(recipientAgentId)}`,
        { method: 'DELETE' },
      ),
    listSettingsAudit: (filters) => {
      const params = new URLSearchParams();
      for (const key of [
        'actor', 'action', 'targetType', 'targetId', 'from', 'to',
      ] as const) {
        const value = filters?.[key];
        if (value) params.set(key, value);
      }
      params.set('limit', String(filters?.limit ?? 50));
      params.set('offset', String(filters?.offset ?? 0));
      return call(`${BASE}/audit-logs?${params.toString()}`);
    },
    getSystemSecurity: () => call(`${BASE}/system-security`),
  };
}
