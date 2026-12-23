/**
 * Integration: device sessions list/revoke (token-redacted),
 * immediate revocation, absolute expiry cap, cross-tenant denial,
 * locked membership, mail-enabled reset via sink.
 */
import {
  HEADERS,
  cookieJar,
  createIdentityHarness,
  generateTotp,
  type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

const ORG_B = '00000000-0000-4000-8000-000000000002';
const ORG_C = '00000000-0000-4000-8000-000000000003';

describe('identity integration (sessions + tenant)', () => {
  let h: IdentityHarness;
  let ownerId: string;
  let participantId: string;
  let ownerSecret: string;
  let ownerCookie: string;

  const signIn = async (email: string, password: string) => {
    const res = await fetch(`${h.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ email, password }),
    });
    return { res, cookie: cookieJar(res), body: (await res.clone().json().catch(() => ({}))) as Record<string, never> };
  };
  const me = async (cookie: string) => {
    const res = await fetch(`${h.base}/identity/me`, {
      headers: { ...HEADERS, cookie },
    });
    return { status: res.status, body: (await res.json()) as Record<string, never> };
  };
  const stepUp = async (cookie: string, secret: string) => {
    const res = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie },
      body: JSON.stringify({ code: generateTotp(secret) }),
    });
    return { status: res.status, cookie: cookieJar(res) || cookie };
  };

  beforeAll(async () => {
    h = await createIdentityHarness();
    ownerId = await h.seedUser({
      email: 'owner@example.test',
      password: 'OwnerPass123!',
      role: 'owner',
    });
    participantId = await h.seedUser({
      email: 'member@example.test',
      password: 'MemberPass123!',
      role: 'participant',
    });
    // Owner is only a participant in org B (tenant-scoped roles).
    await h.store.upsertMembership({
      organizationId: ORG_B,
      userId: ownerId,
      role: 'participant',
      status: 'active',
    });
    const { cookie } = await signIn('owner@example.test', 'OwnerPass123!');
    const enable = await fetch(`${h.base}/api/auth/two-factor/enable`, {
      method: 'POST',
      headers: { ...HEADERS, cookie },
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    const enableBody = (await enable.json()) as { totpURI: string };
    ownerSecret = new URL(enableBody.totpURI).searchParams.get('secret') as string;
    ownerCookie = (await stepUp(cookie, ownerSecret)).cookie;
  });
  afterAll(async () => h.close());

  it('participant sessions list is token-redacted; revoke is immediate', async () => {
    const first = await signIn('member@example.test', 'MemberPass123!');
    const second = await signIn('member@example.test', 'MemberPass123!');
    expect((await me(first.cookie)).body).toMatchObject({
      role: 'participant',
      gate: 'ok',
    });
    const list = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie: second.cookie },
    });
    const listBody = (await list.json()) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(list.status).toBe(200);
    expect(listBody.sessions.length).toBeGreaterThanOrEqual(2);
    for (const session of listBody.sessions) {
      expect(session).not.toHaveProperty('token');
    }
    const storedTokens = h.db.session.map((s) => String(s.token));
    expect(JSON.stringify(listBody)).not.toContain(storedTokens[0]);

    const target = listBody.sessions.find((s) => !s.current) as {
      sessionId: string;
    };
    const revoke = await fetch(
      `${h.base}/identity/sessions/${target.sessionId}/revoke`,
      { method: 'POST', headers: { ...HEADERS, cookie: second.cookie }, body: '{}' },
    );
    expect(revoke.status).toBe(200);
    // Revoked device denied on the very next request.
    expect((await me(first.cookie)).status).toBe(401);
    expect((await me(second.cookie)).status).toBe(200);

    // Revoking another user's session id is a non-disclosing 404.
    const ownerSessions = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie: ownerCookie },
    });
    const ownerList = (await ownerSessions.json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    const cross = await fetch(
      `${h.base}/identity/sessions/${ownerList.sessions[0].sessionId}/revoke`,
      { method: 'POST', headers: { ...HEADERS, cookie: second.cookie }, body: '{}' },
    );
    expect(cross.status).toBe(404);
  });

  it('revoke-others is Gate B sensitive and keeps current assurance', async () => {
    h.setMockEmail('owner@example.test');
    const other = await h.oauthFlow();
    expect(other.cookie).toContain('session_token');
    const attempt = () => fetch(`${h.base}/identity/sessions/revoke-others`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: '{}',
    });
    // Without a one-shot confirmation nothing is revoked.
    const blocked = await attempt();
    expect(blocked.status).toBe(403);
    const blockedBody = (await blocked.json()) as {
      error: { details: {
        identityCode: string; action: string; payloadDigest: string;
      } };
    };
    expect(blockedBody.error.details.identityCode)
      .toBe('sensitive_confirmation_required');
    expect((await me(other.cookie)).status).toBe(200);
    const confirm = await fetch(`${h.base}/identity/sensitive-confirmations`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({
        code: generateTotp(ownerSecret),
        action: blockedBody.error.details.action,
        payloadDigest: blockedBody.error.details.payloadDigest,
      }),
    });
    expect(confirm.status).toBe(200);
    const res = await attempt();
    expect(res.status).toBe(200);
    expect((await me(other.cookie)).status).toBe(401);
    // Current session just proved the code: Gate A stays open.
    expect((await me(ownerCookie)).body.gate).toBe('ok');
    // Confirmation was one-shot: a second revoke needs a new code.
    expect((await attempt()).status).toBe(403);
  });
  it('cross-tenant switch denied; tenant role applies after switch', async () => {
    const denied = await fetch(`${h.base}/identity/active-organization`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ organizationId: ORG_C }),
    });
    expect(denied.status).toBe(404);

    const switched = await fetch(`${h.base}/identity/active-organization`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ organizationId: ORG_B }),
    });
    expect(switched.status).toBe(200);
    expect((await me(ownerCookie)).body).toMatchObject({
      organizationId: ORG_B,
      role: 'participant',
      gate: 'ok',
    });

    const back = await fetch(`${h.base}/identity/active-organization`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ organizationId: DEFAULT_ORGANIZATION_ID }),
    });
    expect(back.status).toBe(200);
    // Assurance was cleared on switch; owner authority needs a code.
    expect((await me(ownerCookie)).body.gate).toBe('step_up_required');
    ownerCookie = (await stepUp(ownerCookie, ownerSecret)).cookie;
  });

  it('locked membership loses authority immediately, sign-out still works', async () => {
    const { cookie } = await signIn('member@example.test', 'MemberPass123!');
    await h.store.upsertMembership({
      organizationId: DEFAULT_ORGANIZATION_ID,
      userId: participantId,
      role: 'participant',
      status: 'locked',
    });
    expect((await me(cookie)).status).toBe(403);
    const sessions = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie },
    });
    expect(sessions.status).toBe(403);
    const signOut = await fetch(`${h.base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { ...HEADERS, cookie },
      body: '{}',
    });
    expect(signOut.status).toBe(200);
    await h.store.upsertMembership({
      organizationId: DEFAULT_ORGANIZATION_ID,
      userId: participantId,
      role: 'participant',
      status: 'active',
    });
  });

  it('absolute cap revokes session on auth and identity routes', async () => {
    const { cookie } = await signIn('member@example.test', 'MemberPass123!');
    const second = await signIn('member@example.test', 'MemberPass123!');
    expect((await me(cookie)).status).toBe(200);
    const sessionsBefore = h.db.session.length;
    h.clock.advance(31 * 24 * 3600 * 1000);
    const mine = await me(cookie);
    expect(mine.status).toBe(401);
    expect(JSON.stringify(mine.body)).toContain('absolute_expiry');
    // Cap also blocks the library session route itself.
    const getSession = await fetch(`${h.base}/api/auth/get-session`, {
      headers: { ...HEADERS, cookie: second.cookie },
    });
    expect(getSession.status).toBe(401);
    expect(h.db.session.length).toBeLessThan(sessionsBefore);
    // Entry route still allows fresh sign-in with the dead cookie.
    const fresh = await fetch(`${h.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { ...HEADERS, cookie },
      body: JSON.stringify({
        email: 'member@example.test',
        password: 'MemberPass123!',
      }),
    });
    expect(fresh.status).toBe(200);
  });
});

describe('identity integration (mail enabled, sink)', () => {
  let h: IdentityHarness;
  beforeAll(async () => {
    h = await createIdentityHarness({ mailEnabled: true });
    await h.seedUser({
      email: 'member@example.test',
      password: 'MemberPass123!',
      role: 'participant',
    });
  });
  afterAll(async () => h.close());

  it('password reset goes to sink without storing/logging the URL', async () => {
    const res = await fetch(`${h.base}/api/auth/request-password-reset`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ email: 'member@example.test' }),
    });
    expect(res.status).toBe(200);
    const sent = h.mail.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: 'member@example.test',
      kind: 'password-reset',
    });
    expect(JSON.stringify(sent)).not.toMatch(/token|reset-password\//);
    // Unknown email: same generic response, no mail, no disclosure.
    const unknown = await fetch(`${h.base}/api/auth/request-password-reset`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ email: 'nobody@example.test' }),
    });
    expect(unknown.status).toBe(200);
    expect(h.mail.sent()).toHaveLength(1);
  });
});
