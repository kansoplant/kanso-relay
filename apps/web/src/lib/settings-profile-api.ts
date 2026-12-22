/**
 * Settings S4 client (cookie session): personal profile and
 * own-account security. The client never sends userId/tenant/
 * role — identity is the session. Library account routes are
 * never called directly; these Relay wrappers enforce step-up,
 * rate limit, audit and session revocation server-side.
 * Backup codes come back exactly once on regeneration.
 */
import type { RelayApiClient } from './api';

export interface SettingsProfile {
  userId: string;
  displayName: string | null;
  email: string;
  emailVerified: boolean;
  role: 'owner' | 'admin' | 'participant' | 'monitor';
  organizationId: string;
  hasPassword: boolean;
  providers: string[];
  totpVerified: boolean;
  totpRequired: boolean;
}

export interface SettingsProfileApi {
  getSettingsProfile(): Promise<SettingsProfile>;
  updateSettingsDisplayName(
    displayName: string,
  ): Promise<SettingsProfile>;
  changeSettingsPassword(body: {
    currentPassword: string; newPassword: string;
  }): Promise<{ changed: true }>;
  disableSettingsTotp(body: {
    password?: string;
  }): Promise<{ totpVerified: false; totpRequired: boolean }>;
  regenerateSettingsBackupCodes(body: {
    password?: string;
  }): Promise<{ backupCodes: string[] }>;
}

const BASE = '/identity/settings/profile';

export function createSettingsProfileApi(
  client: RelayApiClient,
): SettingsProfileApi {
  const call = <T>(path: string, init: RequestInit = {}) =>
    client.request<T>(path, { credentials: 'include', ...init });
  const post = (body: unknown): RequestInit => ({
    method: 'POST', body: JSON.stringify(body),
  });
  return {
    getSettingsProfile: () => call(BASE),
    updateSettingsDisplayName: (displayName) => call(BASE, {
      method: 'PATCH', body: JSON.stringify({ displayName }),
    }),
    changeSettingsPassword: (body) =>
      call(`${BASE}/change-password`, post(body)),
    disableSettingsTotp: (body) =>
      call(`${BASE}/totp/disable`, post(body)),
    regenerateSettingsBackupCodes: (body) =>
      call(`${BASE}/totp/backup-codes`, post(body)),
  };
}

/** Stable identityCode from an ApiError-shaped failure, if any. */
export function profileErrorCode(err: unknown): string | null {
  const code = (err as {
    details?: { identityCode?: string };
  })?.details?.identityCode;
  return typeof code === 'string' ? code : null;
}
