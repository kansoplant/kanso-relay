/**
 * M9 Slice 1 integration harness: real Nest app + Better Auth memory
 * adapter + mock OIDC provider simulating Google (loopback only,
 * simulated accounts, sink mail). No real Google/secrets/trial data.
 */
import 'reflect-metadata';
import { createHmac } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express, { json, urlencoded } from 'express';
import { IDENTITY_PROVIDER, type IdentityProvider } from '../src/identity/identity-provider';
import { IdentityModule } from '../src/identity/identity.module';
import { IdentityStoreService } from '../src/identity/identity-store.service';
import {
  DEFAULT_ORGANIZATION_ID,
  makeFakeClock,
  type OrganizationRole,
} from '../src/identity/identity.types';
import { SinkMailAdapter } from '../src/identity/sink-mail.adapter';
import {
  INVITE_STORE, MEMBER_ADMIN_STORE, SETTINGS_AGENTS_STORE,
  SETTINGS_SECURITY_STORE,
} from '../src/identity/identity.module';
import type { MemorySettingsAgentsStore } from '../src/identity/memory-settings-agents-store';
import type { MemorySettingsSecurityStore } from '../src/identity/memory-settings-security-store';
import type { MemberAdminStore } from '../src/identity/member-admin-store';
import type { InviteStore } from '../src/identity/invite-store';
import { InviteService } from '../src/identity/invite.service';
import { InviteAcceptService } from '../src/identity/invite-accept.service';
import {
  MailOutboxService,
  type MailSender,
} from '../src/identity/mail-outbox.service';
import { MemoryInviteStore } from '../src/identity/memory-invite-store';

jest.setTimeout(60000);

export const ORIGIN = 'https://relay.example.test';
export const HEADERS = {
  'content-type': 'application/json',
  origin: ORIGIN,
  'x-forwarded-proto': 'https',
  'x-forwarded-for': '203.0.113.7',
};

export interface IdentityHarness {
  base: string;
  db: Record<string, Array<Record<string, unknown>>>;
  provider: IdentityProvider;
  store: IdentityStoreService;
  mail: SinkMailAdapter;
  invites: InviteService;
  accept: InviteAcceptService;
  mailOutbox: MailOutboxService;
  inviteStore: MemoryInviteStore;
  memberAdminStore: MemberAdminStore;
  settingsAgentsStore: MemorySettingsAgentsStore;
  settingsSecurityStore: MemorySettingsSecurityStore;
  clock: ReturnType<typeof makeFakeClock>;
  setMockEmail(email: string): void;
  seedUser(input: {
    email: string;
    password?: string;
    role?: OrganizationRole;
    organizationId?: string;
  }): Promise<string>;
  oauthFlow(): Promise<{ status: number; cookie: string; signupDisabled: boolean }>;
  /** Sign in + enroll TOTP if needed + step-up; returns cookie. */
  managerCookie(email: string, password: string): Promise<string>;
  /** Fresh step-up on an existing manager session cookie. */
  stepUp(cookie: string, email: string): Promise<string>;
  /** Register a manually enrolled manager cookie+secret. */
  registerManager(cookie: string, email: string, secret: string): void;
  /** Current TOTP code for an enrolled manager (simulated). */
  totpCode(email: string): string;
  /** Gate B: mint a one-shot confirmation for action+digest. */
  confirmSensitive(
    cookie: string, email: string, action: string, payloadDigest: string,
  ): Promise<void>;
  /**
   * When a request was rejected `sensitive_confirmation_required`
   * and the cookie belongs to a known manager, confirm in place
   * and retry the identical request once (the UI flow). Returns
   * the retry result, or null when not applicable.
   */
  retrySensitive(input: {
    cookie?: string;
    method: string;
    path: string;
    body?: unknown;
    headers?: Record<string, string>;
    firstBody: unknown;
  }): Promise<{
    status: number;
    body: Record<string, unknown>;
    headers: Headers;
    res: Response;
  } | null>;
  close(): Promise<void>;
}

export function cookieJar(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function generateTotp(secretBase32: string, at = Date.now()): string {
  const clean = secretBase32.replace(/=+$/, '').toUpperCase();
  let bits = '';
  for (const ch of clean) bits += BASE32.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) {
    key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code =
    ((digest[offset] & 0x7f) << 24) |
    (digest[offset + 1] << 16) |
    (digest[offset + 2] << 8) |
    digest[offset + 3];
  return String(code % 1_000_000).padStart(6, '0');
}

/** Mock OIDC provider simulating Google (loopback, simulated). */
export async function createMockOAuth(): Promise<{
  base: string;
  setEmail(email: string): void;
  close(): void;
}> {
  let mockEmail = 'owner@example.test';
  const mock = express();
  mock.use(urlencoded({ extended: true }), json());
  mock.get('/authorize', (req, res) => {
    res.redirect(
      `${req.query.redirect_uri}?code=mock-code&state=${encodeURIComponent(String(req.query.state))}`,
    );
  });
  mock.post('/token', (_req, res) => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const idToken = `${b64({ alg: 'none' })}.${b64({
      sub: `sub-${mockEmail}`,
      email: mockEmail,
      email_verified: true,
      name: 'Sim User',
      aud: 'mock',
      iss: 'mock',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.sig`;
    res.json({ access_token: 'mock-access', token_type: 'Bearer', id_token: idToken });
  });
  mock.get('/userinfo', (_req, res) => {
    res.json({
      sub: `sub-${mockEmail}`,
      email: mockEmail,
      email_verified: true,
      name: 'Sim User',
    });
  });
  const server = mock.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`,
    setEmail(email: string) { mockEmail = email; },
    close() { server.close(); },
  };
}

export async function createIdentityHarness(options: {
  mailEnabled?: boolean;
  mailSender?: MailSender;
  /** Capture metadata-only audit rows (S4 profile tests). */
  audit?: { record(input: Record<string, unknown>): Promise<unknown> };
} = {}): Promise<IdentityHarness> {
  const inviteStore = new MemoryInviteStore();
  const mockOAuth = await createMockOAuth();
  const mockBase = mockOAuth.base;

  const db: Record<string, Array<Record<string, unknown>>> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    twoFactor: [],
  };
  const clock = makeFakeClock();
  const totpSecrets = new Map<string, string>();
  const cookieEmails = new Map<string, string>();

  @Module({
    imports: [
      IdentityModule.register({
        config: {
          enabled: true,
          secret: 'test-secret-test-secret-test-secret-0123456789',
          baseUrl: ORIGIN,
          trustedOrigins: [ORIGIN],
          mailEnabled: options.mailEnabled ?? false,
          oauthProviderId: 'mockgoogle',
          // Simulated test key only (64 hex), never a real secret.
          outboxKey: 'ab'.repeat(32),
        },
        databaseMode: 'memory',
        memoryDb: db,
        clock,
        inviteStore,
        mailSender: options.mailSender,
        audit: options.audit,
        mockOAuth: {
          providerId: 'mockgoogle',
          authorizationUrl: `${mockBase}/authorize`,
          tokenUrl: `${mockBase}/token`,
          userInfoUrl: `${mockBase}/userinfo`,
        },
      }),
    ],
  })
  class TestAppModule {}

  const nest = await NestFactory.create(TestAppModule, {
    bodyParser: false,
    logger: false,
  });
  const expressApp = nest.getHttpAdapter().getInstance();
  expressApp.set('trust proxy', 1);
  const jsonParser = json({ limit: '1mb' });
  const urlParser = urlencoded({ extended: true, limit: '1mb' });
  expressApp.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api/auth/')) return next();
    return jsonParser(req, res, (err?: unknown) =>
      err ? next(err) : urlParser(req, res, next),
    );
  });
  await nest.listen(0, '127.0.0.1');
  const port = (nest.getHttpServer().address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const provider = nest.get<IdentityProvider>(IDENTITY_PROVIDER);
  const store = nest.get(IdentityStoreService);
  const mail = nest.get(SinkMailAdapter);
  const invites = nest.get(InviteService);
  const accept = nest.get(InviteAcceptService);
  const mailOutbox = nest.get(MailOutboxService);
  void nest.get<InviteStore>(INVITE_STORE);

  return {
    base,
    db,
    provider,
    store,
    mail,
    invites,
    accept,
    mailOutbox,
    inviteStore,
    memberAdminStore: nest.get<MemberAdminStore>(MEMBER_ADMIN_STORE),
    settingsAgentsStore:
      nest.get<MemorySettingsAgentsStore>(SETTINGS_AGENTS_STORE),
    settingsSecurityStore:
      nest.get<MemorySettingsSecurityStore>(SETTINGS_SECURITY_STORE),
    clock,
    setMockEmail(email: string) {
      mockOAuth.setEmail(email);
    },
    async seedUser({ email, password, role, organizationId }) {
      const { userId } = await provider.createInvitedUser({
        email,
        displayName: 'Sim User',
        password,
      });
      if (role) {
        await store.upsertMembership({
          organizationId: organizationId ?? DEFAULT_ORGANIZATION_ID,
          userId,
          role,
          status: 'active',
        });
      }
      return userId;
    },
    async oauthFlow() {
      let res = await fetch(`${base}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ provider: 'mockgoogle', callbackURL: '/' }),
      });
      const body = (await res.json().catch(() => ({}))) as { url?: string };
      const stateCookie = cookieJar(res);
      res = await fetch(body.url as string, { redirect: 'manual' });
      const callback = new URL(res.headers.get('location') as string);
      res = await fetch(`${base}${callback.pathname}${callback.search}`, {
        headers: { ...HEADERS, cookie: stateCookie },
        redirect: 'manual',
      });
      const location = res.headers.get('location') ?? '';
      return {
        status: res.status,
        cookie: cookieJar(res),
        signupDisabled: location.includes('signup_disabled'),
      };
    },
    async managerCookie(email, password) {
      let res = await fetch(`${base}/api/auth/sign-in/email`, {
        method: 'POST', headers: HEADERS,
        body: JSON.stringify({ email, password }),
      });
      let cookie = cookieJar(res);
      const me = await (await fetch(`${base}/identity/me`, {
        headers: { ...HEADERS, cookie },
      })).json() as { gate: string; totpVerified: boolean };
      if (!me.totpVerified) {
        const enable = await fetch(`${base}/api/auth/two-factor/enable`, {
          method: 'POST', headers: { ...HEADERS, cookie },
          body: JSON.stringify({ password }),
        });
        const body = (await enable.json()) as { totpURI: string };
        const secret = new URL(body.totpURI).searchParams.get('secret') as string;
        res = await fetch(`${base}/identity/step-up`, {
          method: 'POST', headers: { ...HEADERS, cookie },
          body: JSON.stringify({ code: generateTotp(secret) }),
        });
        cookie = cookieJar(res) || cookie;
        // Remember the secret for later step-ups in this harness.
        totpSecrets.set(email, secret);
      } else if (me.gate !== 'ok') {
        const secret = totpSecrets.get(email) as string;
        res = await fetch(`${base}/identity/step-up`, {
          method: 'POST', headers: { ...HEADERS, cookie },
          body: JSON.stringify({ code: generateTotp(secret) }),
        });
        cookie = cookieJar(res) || cookie;
      }
      cookieEmails.set(cookie, email);
      return cookie;
    },
    async stepUp(cookie, email) {
      const secret = totpSecrets.get(email) as string;
      const res = await fetch(`${base}/identity/step-up`, {
        method: 'POST', headers: { ...HEADERS, cookie },
        body: JSON.stringify({ code: generateTotp(secret) }),
      });
      if (res.status !== 200) {
        throw new Error(`step-up failed with ${res.status}`);
      }
      const next = cookieJar(res) || cookie;
      cookieEmails.set(next, email);
      return next;
    },
    registerManager(cookie, email, secret) {
      cookieEmails.set(cookie, email);
      totpSecrets.set(email, secret);
    },
    totpCode(email) {
      return generateTotp(totpSecrets.get(email) as string);
    },
    async confirmSensitive(cookie, email, action, payloadDigest) {
      const secret = totpSecrets.get(email) as string;
      const res = await fetch(`${base}/identity/sensitive-confirmations`, {
        method: 'POST',
        headers: { ...HEADERS, cookie },
        body: JSON.stringify({
          code: generateTotp(secret), action, payloadDigest,
        }),
      });
      if (res.status !== 200) {
        throw new Error(`sensitive confirmation failed with ${res.status}`);
      }
    },
    async retrySensitive(this: IdentityHarness, input) {
      const details = (input.firstBody as {
        error?: { details?: {
          identityCode?: string; action?: string; payloadDigest?: string;
        } };
      })?.error?.details;
      if (details?.identityCode !== 'sensitive_confirmation_required' ||
          !input.cookie || !details.action || !details.payloadDigest) {
        return null;
      }
      const email = cookieEmails.get(input.cookie);
      if (!email || !totpSecrets.has(email)) return null;
      await this.confirmSensitive(
        input.cookie, email, details.action, details.payloadDigest);
      const res = await fetch(`${base}${input.path}`, {
        method: input.method,
        headers: { ...HEADERS, ...input.headers, cookie: input.cookie },
        body: input.body === undefined
          ? undefined : JSON.stringify(input.body),
      });
      const body = (await res.json().catch(() => ({}))) as
        Record<string, unknown>;
      return { status: res.status, body, headers: res.headers, res };
    },
    async close() {
      await nest.close();
      mockOAuth.close();
    },
  };
}
