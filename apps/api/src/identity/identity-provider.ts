/**
 * OIDC boundary (spec §3A.2): the thin identity contract Relay core
 * depends on. Better Auth 1.7.30 (embedded) implements it today; a
 * customer IdP (Keycloak/Google Workspace/Microsoft) can implement the
 * same contract later without touching roles, membership, Monitor or
 * messaging code. Library tables/API types must not leak past here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export const IDENTITY_PROVIDER = 'IDENTITY_PROVIDER';

/**
 * Authenticated human session as the core sees it. `sessionToken` is
 * server-internal (revoke/update calls); controllers must never
 * serialize it. Session tokens are stored verbatim by the library
 * under the Owner exception (spec §3A.4) — never log this object.
 */
export interface IdentitySession {
  sessionId: string;
  sessionToken: string;
  userId: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
  /** Verified TOTP enrollment (false while enrollment is pending). */
  totpVerified: boolean;
  activeOrganizationId: string | null;
  createdAt: Date;
  expiresAt: Date;
}

/** Device/session row safe to show the owner: no token, ever. */
export interface DeviceSession {
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  current: boolean;
}

export interface TotpVerifyResult {
  ok: boolean;
  status: number;
  /** Set-Cookie values from session rotation, forwarded verbatim. */
  setCookies: string[];
  /** Session id after rotation (proof binds to this, never the old). */
  session: IdentitySession | null;
}

export interface IdentityUserSummary {
  userId: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
  totpVerified: boolean;
  /** Linked login methods, e.g. ['credential', 'google']. */
  providers: string[];
}

/** Own-account security state for the profile surface (S4). */
export interface ProfileSecurityState {
  /** A credential account with a password hash exists. */
  hasPassword: boolean;
  emailVerified: boolean;
  totpVerified: boolean;
  /** Linked login methods, e.g. ['credential', 'google']. */
  providers: string[];
}

/**
 * Result of a library account mutation called server-side (S4).
 * `code` is the library error code (never a secret); `setCookies`
 * carries session rotation verbatim. Plaintext backup codes are
 * present only on regeneration success and are shown once.
 */
export interface AccountMutationResult {
  ok: boolean;
  status: number;
  code: string | null;
  setCookies: string[];
  backupCodes?: string[];
}

export interface CreateInvitedUserInput {
  email: string;
  displayName: string;
  /** Omit for Google-only invitees (passwordless TOTP enrollment). */
  password?: string;
}

export interface IdentityProvider {
  readonly enabled: boolean;
  /** Serve the library auth handler for an allowlisted /api/auth route. */
  handleAuthRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Resolve the session cookie, or null. No cookie cache (spec §7). */
  getSession(headers: Record<string, string | string[] | undefined>): Promise<IdentitySession | null>;
  /** Verify a TOTP/backup code for step-up; rotates the session. */
  verifyTotp(
    headers: Record<string, string | string[] | undefined>,
    code: string,
    method: 'totp' | 'backup-code',
  ): Promise<TotpVerifyResult>;
  listDeviceSessions(userId: string, currentSessionId: string): Promise<DeviceSession[]>;
  /** Revoke one of the user's sessions by id. False if not theirs. */
  revokeDeviceSession(userId: string, sessionId: string): Promise<boolean>;
  revokeOtherSessions(userId: string, currentSessionId: string): Promise<number>;
  /** Revoke by token (absolute-cap enforcement). */
  revokeSessionToken(sessionToken: string): Promise<void>;
  setActiveOrganization(sessionToken: string, organizationId: string): Promise<void>;
  /**
   * Server-side account creation for an accepted invite (Slice 2) or
   * Owner activation (Slice 4). There is no public sign-up path:
   * free registration is disabled in the library and 404-allowlisted.
   */
  createInvitedUser(input: CreateInvitedUserInput): Promise<{ userId: string }>;
  /** Exact-email lookup (normalized); null when no such account. */
  findUserByEmail(email: string): Promise<IdentityUserSummary | null>;
  /** Summaries for member lists; unknown ids are omitted. */
  listUsersByIds(userIds: string[]): Promise<IdentityUserSummary[]>;
  /**
   * Create-or-reuse the invited user inside the caller's acceptance
   * transaction (Slice 2 atomic acceptance). `handle` is an opaque
   * transaction handle owned by the Relay store (PostgreSQL: the
   * TypeORM QueryRunner of the acceptance transaction, so library
   * user/account rows and Relay membership/grants/invite/audit
   * commit or roll back together; memory: null). An existing user
   * is reused; a credential is added only when none exists (an
   * existing password is never overwritten by invite acceptance).
   */
  createInvitedUserTx(
    handle: unknown,
    input: CreateInvitedUserInput,
  ): Promise<{ userId: string; created: boolean }>;
  /**
   * Compensation for memory mode only: remove a user created by
   * createInvitedUserTx when the Relay side then failed. No-op in
   * PostgreSQL mode, where the transaction rollback already did it.
   */
  rollbackCreatedUser(userId: string): Promise<void>;
  /**
   * Sign in with email+password after password acceptance so the
   * invitee lands signed in. Null when credentials do not match
   * (e.g. existing account with a different password); acceptance
   * itself is unaffected.
   */
  signInWithPassword(
    email: string,
    password: string,
  ): Promise<{ setCookies: string[] } | null>;
  /**
   * Settings S4 own-account mutations. These call the library's
   * server API with the caller's session headers; the matching
   * library HTTP routes (/change-password, /two-factor/disable,
   * /two-factor/generate-backup-codes, /update-user) stay OFF the
   * route allowlist so Relay policy (step-up, rate limit, audit,
   * session revocation) cannot be bypassed. The session in
   * `headers` is the only identity — no userId parameter exists,
   * so cross-user mutation is structurally impossible here.
   */
  getProfileSecurityState(
    userId: string,
  ): Promise<ProfileSecurityState | null>;
  updateDisplayName(
    headers: Record<string, string | string[] | undefined>,
    displayName: string,
  ): Promise<AccountMutationResult>;
  /** Always revokes other sessions; current session rotates. */
  changePassword(
    headers: Record<string, string | string[] | undefined>,
    currentPassword: string,
    newPassword: string,
  ): Promise<AccountMutationResult>;
  disableTotp(
    headers: Record<string, string | string[] | undefined>,
    password?: string,
  ): Promise<AccountMutationResult>;
  regenerateBackupCodes(
    headers: Record<string, string | string[] | undefined>,
    password?: string,
  ): Promise<AccountMutationResult>;
}

/** Provider used when IDENTITY_ENABLED is off: everything inert. */
export class DisabledIdentityProvider implements IdentityProvider {
  readonly enabled = false;
  async handleAuthRequest(): Promise<void> {
    throw new Error('identity is disabled');
  }
  async getSession(): Promise<null> {
    return null;
  }
  async verifyTotp(): Promise<TotpVerifyResult> {
    return { ok: false, status: 404, setCookies: [], session: null };
  }
  async listDeviceSessions(): Promise<DeviceSession[]> {
    return [];
  }
  async revokeDeviceSession(): Promise<boolean> {
    return false;
  }
  async revokeOtherSessions(): Promise<number> {
    return 0;
  }
  async revokeSessionToken(): Promise<void> {}
  async setActiveOrganization(): Promise<void> {}
  async createInvitedUser(): Promise<{ userId: string }> {
    throw new Error('identity is disabled');
  }
  async findUserByEmail(): Promise<null> {
    return null;
  }
  async listUsersByIds(): Promise<IdentityUserSummary[]> {
    return [];
  }
  async createInvitedUserTx(): Promise<{ userId: string; created: boolean }> {
    throw new Error('identity is disabled');
  }
  async rollbackCreatedUser(): Promise<void> {}
  async signInWithPassword(): Promise<{ setCookies: string[] } | null> {
    return null;
  }
  async getProfileSecurityState(): Promise<ProfileSecurityState | null> {
    return null;
  }
  async updateDisplayName(): Promise<AccountMutationResult> {
    return { ok: false, status: 404, code: 'identity_disabled', setCookies: [] };
  }
  async changePassword(): Promise<AccountMutationResult> {
    return { ok: false, status: 404, code: 'identity_disabled', setCookies: [] };
  }
  async disableTotp(): Promise<AccountMutationResult> {
    return { ok: false, status: 404, code: 'identity_disabled', setCookies: [] };
  }
  async regenerateBackupCodes(): Promise<AccountMutationResult> {
    return { ok: false, status: 404, code: 'identity_disabled', setCookies: [] };
  }
}
