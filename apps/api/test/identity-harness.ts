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
  clock: ReturnType<typeof makeFakeClock>;
  setMockEmail(email: string): void;
  seedUser(input: {
    email: string;
    password?: string;
    role?: OrganizationRole;
    organizationId?: string;
  }): Promise<string>;
  oauthFlow(): Promise<{ status: number; cookie: string; signupDisabled: boolean }>;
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

export async function createIdentityHarness(options: {
  mailEnabled?: boolean;
} = {}): Promise<IdentityHarness> {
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
  const mockServer = mock.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => mockServer.once('listening', resolve));
  const mockPort = (mockServer.address() as { port: number }).port;
  const mockBase = `http://127.0.0.1:${mockPort}`;

  const db: Record<string, Array<Record<string, unknown>>> = {
    user: [],
    session: [],
    account: [],
    verification: [],
    twoFactor: [],
  };
  const clock = makeFakeClock();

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
        },
        databaseMode: 'memory',
        memoryDb: db,
        clock,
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

  return {
    base,
    db,
    provider,
    store,
    mail,
    clock,
    setMockEmail(email: string) {
      mockEmail = email;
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
    async close() {
      await nest.close();
      mockServer.close();
    },
  };
}
