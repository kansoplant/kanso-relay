/**
 * Better Auth account mutations behind the IdentityProvider
 * contract (Settings S4): display-name update, password change,
 * TOTP disable and backup-code regeneration, plus the step-up /
 * sign-in verify calls that share the same server-API shape.
 *
 * These run server-side via `auth.api.*` with the caller's
 * session headers. The matching library HTTP routes stay OFF the
 * route allowlist (identity-routes.ts): direct routes would
 * bypass Relay step-up, rate limit, audit and session-revocation
 * policy, `generate-backup-codes` there needs only a session
 * (password optional for passwordless accounts), and
 * `change-password` returns a session token in its body. Here
 * the token is discarded, only Set-Cookie rotation is forwarded,
 * and plaintext backup codes surface exactly once to the caller.
 * Error codes are mapped to stable Relay codes by the service;
 * library messages (which may echo input) never propagate.
 */
import type {
  AccountMutationResult, IdentitySession, TotpVerifyResult,
} from './identity-provider';
import { normalizeEmail } from './identity.types';

type Headers = Record<string, string | string[] | undefined>;
type ApiFn = (input: unknown) => Promise<Response>;
type FromNodeHeaders = typeof import('better-auth/node').fromNodeHeaders;

export interface BetterAuthAccountDeps {
  api: Record<string, ApiFn>;
  fromNodeHeaders: FromNodeHeaders;
  getSession: (headers: Headers) => Promise<IdentitySession | null>;
}

export class BetterAuthAccount {
  constructor(private readonly deps: BetterAuthAccountDeps) {}

  private async call(
    name: string, body: Record<string, unknown>, headers?: Headers,
  ): Promise<{ result: AccountMutationResult; json: Record<string, unknown> }> {
    const fn = this.deps.api[name];
    if (!fn) {
      return {
        result: { ok: false, status: 501, code: 'not_supported', setCookies: [] },
        json: {},
      };
    }
    let response: Response;
    try {
      response = await fn({
        body,
        ...(headers
          ? { headers: this.deps.fromNodeHeaders(headers) }
          : {}),
        asResponse: true,
      });
    } catch {
      // Library throws APIError for some failures instead of
      // returning a Response; treat as a generic rejection. The
      // error object is never logged (it may carry input).
      return {
        result: { ok: false, status: 400, code: 'rejected', setCookies: [] },
        json: {},
      };
    }
    const setCookies = response.headers.getSetCookie?.() ?? [];
    const json = (await response.json().catch(() => ({}))) as
      Record<string, unknown>;
    if (!response.ok) {
      const code = typeof json.code === 'string' ? json.code : 'rejected';
      return {
        result: { ok: false, status: response.status, code, setCookies },
        json,
      };
    }
    return {
      result: { ok: true, status: response.status, code: null, setCookies },
      json,
    };
  }

  async updateDisplayName(
    headers: Headers, displayName: string,
  ): Promise<AccountMutationResult> {
    // Only `name` is sent: update-user accepts arbitrary additional
    // fields, and Relay must never forward client-chosen ones.
    const { result } = await this.call(
      'updateUser', { name: displayName }, headers);
    return result;
  }

  async changePassword(
    headers: Headers, currentPassword: string, newPassword: string,
  ): Promise<AccountMutationResult> {
    const { result } = await this.call('changePassword', {
      currentPassword,
      newPassword,
      // Forced: a password change must evict other devices. The
      // library deletes every session and rotates the current one;
      // its body token is discarded, Set-Cookie is forwarded.
      revokeOtherSessions: true,
    }, headers);
    return result;
  }

  async disableTotp(
    headers: Headers, password?: string,
  ): Promise<AccountMutationResult> {
    const { result } = await this.call(
      'disableTwoFactor',
      password === undefined ? {} : { password },
      headers,
    );
    return result;
  }

  async regenerateBackupCodes(
    headers: Headers, password?: string,
  ): Promise<AccountMutationResult> {
    const { result, json } = await this.call(
      'generateBackupCodes',
      password === undefined ? {} : { password },
      headers,
    );
    if (!result.ok) return result;
    const codes = Array.isArray(json.backupCodes)
      ? json.backupCodes.filter(
          (c): c is string => typeof c === 'string')
      : [];
    if (codes.length === 0) {
      return { ok: false, status: 502, code: 'empty_backup_codes', setCookies: [] };
    }
    return { ...result, backupCodes: codes };
  }

  /** Step-up verify; rotates the session, proof binds to the new id. */
  async verifyTotp(
    headers: Headers, code: string, method: 'totp' | 'backup-code',
  ): Promise<TotpVerifyResult> {
    const name = method === 'totp' ? 'verifyTOTP' : 'verifyBackupCode';
    const { result } = await this.call(name, { code }, headers);
    if (!result.ok) {
      return {
        ok: false, status: result.status,
        setCookies: result.setCookies, session: null,
      };
    }
    let session: IdentitySession | null = null;
    if (result.setCookies.length > 0) {
      const cookie = result.setCookies
        .map((c) => c.split(';')[0]).join('; ');
      session = await this.deps.getSession({ ...headers, cookie });
    }
    session ??= await this.deps.getSession(headers);
    return {
      ok: true, status: result.status,
      setCookies: result.setCookies, session,
    };
  }

  async signInWithPassword(
    email: string, password: string,
  ): Promise<{ setCookies: string[] } | null> {
    const { result } = await this.call('signInEmail', {
      email: normalizeEmail(email), password,
    });
    return result.ok ? { setCookies: result.setCookies } : null;
  }
}
