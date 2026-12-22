/**
 * Better Auth 1.7.30 (pinned) behind the IdentityProvider contract.
 *
 * Invite-only: email sign-up and Google sign-up are both disabled in
 * the library (strangers create nothing), same-email Google links to
 * the existing Relay account, TOTP allows passwordless enrollment
 * for Google-only privileged users while credential users still must
 * present their password (Slice 0, criterion 6). Cookie cache is off
 * so revocation is immediate; cookies are Secure/HttpOnly/SameSite
 * Lax. Session tokens at rest are verbatim under the Owner exception
 * (spec §3A.4) — never log session objects from here.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { IdentityConfig } from './identity-config';
import type {
  CreateInvitedUserInput, DeviceSession,
  IdentityProvider, IdentitySession, IdentityUserSummary,
  ProfileSecurityState, TotpVerifyResult,
} from './identity-provider';
import { BetterAuthAccount } from './better-auth-account';
import {
  memoryDeleteUser, memoryFindUserByEmail, memoryHasPassword,
  memoryListUsersByIds, listDeviceSessions, pgCreateInvitedUserTx,
  pgFindUserByEmail, pgHasPassword, pgListUsersByIds,
  revokeDeviceSession, revokeOtherSessions,
  type MemoryTables, type QueryHandle,
} from './better-auth-users';
import {
  IDENTITY_SESSION_EXPIRES_IN_SECONDS, normalizeEmail,
} from './identity.types';

export interface MockOAuthProvider {
  providerId: string;
  authorizationUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
}

export interface BetterAuthAdapterOptions {
  config: IdentityConfig;
  /**
   * Password-reset mail sink: enqueues into the transactional
   * outbox (Slice 4). The action URL must never be logged here.
   */
  onPasswordResetMail: (input: {
    email: string;
    actionUrl: string;
  }) => Promise<void>;
  /** Production: pg Pool. Tests: memory-adapter tables object. */
  database: Pool | Record<string, unknown[]>;
  databaseKind: 'postgres' | 'memory';
  /** Test-only mock OIDC provider simulating Google. */
  mockOAuth?: MockOAuthProvider;
  trustForwardedFor?: boolean;
}

// Better Auth ships ESM only; the API compiles to CommonJS. The
// library is loaded lazily via dynamic import (require(esm) on the
// pinned Node 22 runtime; Jest transforms the ESM deps, see the
// jest config in package.json), so flag-off startup never loads it.
// Types stay compile-time only via typeof import().
type Auth = ReturnType<typeof import('better-auth').betterAuth>;
type FromNodeHeaders = typeof import('better-auth/node').fromNodeHeaders;
type HashPassword = typeof import('better-auth/crypto').hashPassword;

async function loadBetterAuth(): Promise<{
  betterAuth: typeof import('better-auth').betterAuth;
  memoryAdapter: typeof import('better-auth/adapters/memory').memoryAdapter;
  hashPassword: HashPassword;
  fromNodeHeaders: FromNodeHeaders;
  toNodeHandler: typeof import('better-auth/node').toNodeHandler;
  genericOAuth: typeof import('better-auth/plugins').genericOAuth;
  twoFactor: typeof import('better-auth/plugins').twoFactor;
}> {
  const [core, memory, crypto, node, plugins] = await Promise.all([
    import('better-auth'),
    import('better-auth/adapters/memory'),
    import('better-auth/crypto'),
    import('better-auth/node'),
    import('better-auth/plugins'),
  ]);
  return {
    betterAuth: core.betterAuth, memoryAdapter: memory.memoryAdapter,
    hashPassword: crypto.hashPassword, fromNodeHeaders: node.fromNodeHeaders,
    toNodeHandler: node.toNodeHandler, genericOAuth: plugins.genericOAuth,
    twoFactor: plugins.twoFactor,
  };
}
type Headers = Record<string, string | string[] | undefined>;

export class BetterAuthAdapter implements IdentityProvider {
  readonly enabled = true;
  private auth!: Auth;
  private handler!: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  private fromNodeHeaders!: FromNodeHeaders;
  private hashPassword!: HashPassword;
  private readonly readyPromise: Promise<void>;
  private readonly pool: Pool | null;
  private readonly memoryTables: MemoryTables | null;

  constructor(options: BetterAuthAdapterOptions) {
    this.pool =
      options.databaseKind === 'postgres' ? (options.database as Pool) : null;
    this.memoryTables =
      options.databaseKind === 'memory'
        ? (options.database as MemoryTables)
        : null;
    this.readyPromise = this.init(options);
  }

  private async init(options: BetterAuthAdapterOptions): Promise<void> {
    const lib = await loadBetterAuth();
    this.fromNodeHeaders = lib.fromNodeHeaders;
    this.hashPassword = lib.hashPassword;
    const { config } = options;
    const trustedProviders = ['google'];
    const plugins: unknown[] = [lib.twoFactor({ issuer: 'KANSO Relay', allowPasswordless: true })];
    if (options.mockOAuth) {
      trustedProviders.push(options.mockOAuth.providerId);
      plugins.push(
        lib.genericOAuth({
          config: [
            {
              providerId: options.mockOAuth.providerId,
              clientId: 'mock',
              clientSecret: 'mock',
              authorizationUrl: options.mockOAuth.authorizationUrl,
              tokenUrl: options.mockOAuth.tokenUrl,
              userInfoUrl: options.mockOAuth.userInfoUrl,
              scopes: ['openid', 'email', 'profile'],
              disableSignUp: true,
            },
          ],
        }),
      );
    }
    this.auth = lib.betterAuth({
      appName: 'KANSO Relay',
      baseURL: config.baseUrl,
      secret: config.secret,
      database:
        options.databaseKind === 'memory'
          ? lib.memoryAdapter(options.database as Record<string, unknown[]>)
          : (options.database as Pool),
      trustedOrigins: config.trustedOrigins,
      emailAndPassword: {
        enabled: true,
        disableSignUp: true,
        requireEmailVerification: false,
        // Reset mail only via the transactional outbox, URL never
        // logged; route itself is allowlisted only when mail is
        // enabled. Enqueue failure propagates as a generic library
        // error — no URL in the message, no silent drop.
        ...(config.mailEnabled
          ? {
              sendResetPassword: async ({ user, url }: { user: { email: string }; url: string }) => {
                await options.onPasswordResetMail({
                  email: user.email,
                  actionUrl: url,
                });
              },
            }
          : {}),
      },
      ...(config.googleClientId && config.googleClientSecret
        ? {
            socialProviders: {
              google: {
                clientId: config.googleClientId,
                clientSecret: config.googleClientSecret,
                disableSignUp: true,
              },
            },
          }
        : {}),
      account: {
        accountLinking: { enabled: true, trustedProviders, allowDifferentEmails: false },
      },
      session: {
        expiresIn: IDENTITY_SESSION_EXPIRES_IN_SECONDS,
        updateAge: 3600,
        freshAge: 300,
        cookieCache: { enabled: false },
        additionalFields: {
          activeOrganizationId: { type: 'string', required: false, input: false },
        },
      },
      rateLimit: {
        enabled: true,
        window: 60,
        max: 100,
        customRules: {
          '/sign-in/email': { window: 60, max: 10 },
          '/sign-in/social': { window: 60, max: 30 },
          '/request-password-reset': { window: 60, max: 5 },
          '/reset-password': { window: 60, max: 10 },
        },
      },
      advanced: {
        useSecureCookies: true,
        ...(options.trustForwardedFor
          ? { ipAddress: { ipAddressHeaders: ['x-forwarded-for'] } }
          : {}),
      },
      plugins: plugins as never[],
    } as never) as unknown as Auth;
    this.handler = lib.toNodeHandler(this.auth as never) as typeof this.handler;
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end().catch(() => undefined);
  }

  async handleAuthRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    await this.readyPromise;
    await this.handler(req, res);
  }

  async getSession(headers: Headers): Promise<IdentitySession | null> {
    await this.readyPromise;
    const result = await this.auth.api
      .getSession({ headers: this.fromNodeHeaders(headers) })
      .catch(() => null);
    if (!result?.session || !result?.user) return null;
    return this.mapSession(result.session, result.user);
  }

  async verifyTotp(
    headers: Headers,
    code: string,
    method: 'totp' | 'backup-code',
  ): Promise<TotpVerifyResult> {
    return (await this.account()).verifyTotp(headers, code, method);
  }

  async listDeviceSessions(userId: string, currentSessionId: string): Promise<DeviceSession[]> {
    return listDeviceSessions(await this.internal(), userId, currentSessionId);
  }

  async revokeDeviceSession(userId: string, sessionId: string): Promise<boolean> {
    return revokeDeviceSession(await this.internal(), userId, sessionId);
  }

  async revokeOtherSessions(userId: string, currentSessionId: string): Promise<number> {
    return revokeOtherSessions(await this.internal(), userId, currentSessionId);
  }

  async revokeSessionToken(sessionToken: string): Promise<void> {
    await (await this.internal()).deleteSession(sessionToken).catch(() => undefined);
  }

  async setActiveOrganization(
    sessionToken: string,
    organizationId: string,
  ): Promise<void> {
    await (await this.internal()).updateSession(sessionToken, {
      activeOrganizationId: organizationId,
    });
  }

  async createInvitedUser(
    input: CreateInvitedUserInput,
  ): Promise<{ userId: string }> {
    const email = normalizeEmail(input.email);
    const internal = await this.internal();
    const existing = await internal.findUserByEmail(email).catch(() => null);
    const existingUser = (existing as { user?: { id: string } } | null)?.user;
    if (existingUser) return { userId: existingUser.id };
    const user = await internal.createUser({
      email,
      name: input.displayName,
      emailVerified: true,
    });
    if (input.password) {
      await internal.createAccount({
        userId: user.id,
        providerId: 'credential',
        accountId: user.id,
        password: await this.hashPassword(input.password),
      });
    }
    return { userId: user.id };
  }

  async findUserByEmail(email: string): Promise<IdentityUserSummary | null> {
    await this.readyPromise;
    return this.pool
      ? pgFindUserByEmail(this.pool, email)
      : memoryFindUserByEmail(this.memoryTables as MemoryTables, email);
  }

  async listUsersByIds(userIds: string[]): Promise<IdentityUserSummary[]> {
    await this.readyPromise;
    return this.pool
      ? pgListUsersByIds(this.pool, userIds)
      : memoryListUsersByIds(this.memoryTables as MemoryTables, userIds);
  }

  async createInvitedUserTx(
    handle: unknown,
    input: CreateInvitedUserInput,
  ): Promise<{ userId: string; created: boolean }> {
    await this.readyPromise;
    if (this.pool) {
      if (!handle) throw new Error('acceptance transaction handle required');
      return pgCreateInvitedUserTx(handle as QueryHandle, input, (pw) =>
        this.hashPassword(pw),
      );
    }
    const before = await this.findUserByEmail(input.email);
    const { userId } = await this.createInvitedUser(input);
    return { userId, created: before === null };
  }

  async rollbackCreatedUser(userId: string): Promise<void> {
    // PostgreSQL: the acceptance transaction rollback already
    // removed the row. Memory: compensate in place.
    if (this.memoryTables) memoryDeleteUser(this.memoryTables, userId);
  }

  async signInWithPassword(
    email: string,
    password: string,
  ): Promise<{ setCookies: string[] } | null> {
    return (await this.account()).signInWithPassword(email, password);
  }

  async getProfileSecurityState(
    userId: string,
  ): Promise<ProfileSecurityState | null> {
    await this.readyPromise;
    const [summary] = await this.listUsersByIds([userId]);
    if (!summary) return null;
    const hasPassword = this.pool
      ? await pgHasPassword(this.pool, userId)
      : memoryHasPassword(this.memoryTables as MemoryTables, userId);
    return {
      hasPassword,
      emailVerified: summary.emailVerified,
      totpVerified: summary.totpVerified,
      providers: summary.providers,
    };
  }

  async updateDisplayName(headers: Headers, displayName: string) {
    return (await this.account()).updateDisplayName(headers, displayName);
  }
  async changePassword(
    headers: Headers, currentPassword: string, newPassword: string,
  ) {
    return (await this.account()).changePassword(
      headers, currentPassword, newPassword);
  }
  async disableTotp(headers: Headers, password?: string) {
    return (await this.account()).disableTotp(headers, password);
  }
  async regenerateBackupCodes(headers: Headers, password?: string) {
    return (await this.account()).regenerateBackupCodes(headers, password);
  }

  private async account(): Promise<BetterAuthAccount> {
    await this.readyPromise;
    return new BetterAuthAccount({
      api: this.auth.api as unknown as Record<
        string, (input: unknown) => Promise<Response>>,
      fromNodeHeaders: this.fromNodeHeaders,
      getSession: (headers) => this.getSession(headers),
    });
  }

  private mapSession(
    session: Record<string, unknown>,
    user: Record<string, unknown>,
  ): IdentitySession {
    return {
      sessionId: String(session.id),
      sessionToken: String(session.token),
      userId: String(user.id),
      email: String(user.email),
      emailVerified: user.emailVerified === true,
      displayName: typeof user.name === 'string' ? user.name : null,
      totpVerified: user.twoFactorEnabled === true,
      activeOrganizationId:
        typeof session.activeOrganizationId === 'string'
          ? session.activeOrganizationId
          : null,
      createdAt: new Date(session.createdAt as string),
      expiresAt: new Date(session.expiresAt as string),
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async internal(): Promise<any> {
    await this.readyPromise;
    const ctx = await (this.auth as unknown as { $context: Promise<unknown> })
      .$context;
    return (ctx as { internalAdapter: unknown }).internalAdapter;
  }
}
