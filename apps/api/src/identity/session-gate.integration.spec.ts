/**
 * ADR-0028 acceptance (plan §7): durable Gate A assurance, Google
 * session without Relay TOTP blocked, 60-minute inactivity soft
 * lock with heartbeat, audit log as Gate B sensitive, dual
 * credential + CSRF still fail-closed. The harness mounts only
 * IdentityModule, so GET /identity/sessions (Gate A authority
 * route) stands in for chat content routes. Simulated only.
 */
import {
  HEADERS, cookieJar, createIdentityHarness, type IdentityHarness,
} from '../../test/identity-harness';

const MIN = 60_000;

describe('session gate integration (ADR-0028)', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let partCookie: string;

  const get = async (path: string, cookie: string,
    headers: Record<string, string> = {}) => {
    const res = await fetch(`${h.base}${path}`, {
      headers: { ...HEADERS, cookie, ...headers },
    });
    const body = (await res.json().catch(() => ({}))) as {
      gate?: string;
      error?: { details?: {
        identityCode?: string; action?: string; payloadDigest?: string;
      } };
      items?: unknown[];
    };
    return { status: res.status, body };
  };
  const post = async (path: string, cookie: string, body: unknown,
    headers: Record<string, string> = {}) => {
    const res = await fetch(`${h.base}${path}`, {
      method: 'POST',
      headers: { ...HEADERS, cookie, ...headers },
      body: JSON.stringify(body),
    });
    const parsed = (await res.json().catch(() => ({}))) as {
      error?: { details?: { identityCode?: string } };
    };
    return { status: res.status, body: parsed };
  };

  beforeAll(async () => {
    h = await createIdentityHarness();
    await h.seedUser({
      email: 'owner@example.test', password: 'OwnerPass123!', role: 'owner',
    });
    await h.seedUser({
      email: 'part@example.test', password: 'PartPass123!',
      role: 'participant',
    });
    ownerCookie = await h.managerCookie(
      'owner@example.test', 'OwnerPass123!');
    const signIn = await fetch(`${h.base}/api/auth/sign-in/email`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({
        email: 'part@example.test', password: 'PartPass123!',
      }),
    });
    partCookie = cookieJar(signIn);
  });
  afterAll(async () => h.close());

  it('Google session without Relay TOTP in-session is blocked at Gate A', async () => {
    h.setMockEmail('owner@example.test');
    const flow = await h.oauthFlow();
    expect((await get('/identity/routing', flow.cookie)).body.gate)
      .toBe('step_up_required');
    const chat = await get('/identity/sessions', flow.cookie);
    expect(chat.status).toBe(403);
    expect(chat.body.error?.details?.identityCode)
      .toBe('step_up_required');
    // The assured session of the same user is unaffected.
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
  });

  it('dual credential cookie+Bearer still fail-closed', async () => {
    const res = await get('/identity/sessions', ownerCookie, {
      authorization: 'Bearer sim-token',
    });
    expect(res.status).toBe(403);
    expect(res.body.error?.details?.identityCode)
      .toBe('dual_credential_rejected');
  });

  it('chat open past 5 and 59 minutes; polls do not move the marker', async () => {
    h.clock.advance(6 * MIN);
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
    for (let i = 0; i < 5; i++) {
      h.clock.advance(10 * MIN);
      expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
    }
    h.clock.advance(3 * MIN); // 59 since assurance
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
  });

  it('heartbeat needs CSRF origin and moves the soft-lock marker', async () => {
    const noOrigin = await fetch(`${h.base}/identity/session/activity`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', cookie: ownerCookie,
      },
      body: '{}',
    });
    expect(noOrigin.status).toBe(403);
    const ok = await post('/identity/session/activity', ownerCookie, {});
    expect(ok.status).toBe(200);
    h.clock.advance(59 * MIN);
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
  });

  it('60 idle minutes soft-locks; unlock with code restores context', async () => {
    h.clock.advance(1 * MIN); // 60 since heartbeat
    const chat = await get('/identity/sessions', ownerCookie);
    expect(chat.status).toBe(403);
    expect(chat.body.error?.details?.identityCode)
      .toBe('session_locked_inactivity');
    expect((await get('/identity/routing', ownerCookie)).body.gate)
      .toBe('session_locked_inactivity');
    // Heartbeat reports the lock, never unlocks.
    const beat = await post('/identity/session/activity', ownerCookie, {});
    expect(beat.status).toBe(403);
    expect(beat.body.error?.details?.identityCode)
      .toBe('session_locked_inactivity');
    // Wrong code stays locked; right code unlocks the same session.
    const wrong = await post('/identity/session/unlock', ownerCookie, {
      code: '000000',
    });
    expect(wrong.status).toBe(401);
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(403);
    const unlock = await post('/identity/session/unlock', ownerCookie, {
      code: h.totpCode('owner@example.test'),
    });
    expect(unlock.status).toBe(200);
    expect((await get('/identity/sessions', ownerCookie)).status).toBe(200);
    expect((await get('/identity/routing', ownerCookie)).body.gate)
      .toBe('ok');
  });

  it('audit log view is Gate B sensitive and one-shot', async () => {
    const blocked = await get('/identity/settings/audit-logs', ownerCookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error?.details?.identityCode)
      .toBe('sensitive_confirmation_required');
    expect(blocked.body.items).toBeUndefined();
    const { action, payloadDigest } = blocked.body.error!.details!;
    await h.confirmSensitive(
      ownerCookie, 'owner@example.test', action!, payloadDigest!);
    const view = await get('/identity/settings/audit-logs', ownerCookie);
    expect(view.status).toBe(200);
    // Confirmation does not carry to the next view.
    const replay = await get('/identity/settings/audit-logs', ownerCookie);
    expect(replay.status).toBe(403);
    expect(replay.body.error?.details?.identityCode)
      .toBe('sensitive_confirmation_required');
  });

  it('participant without TOTP is never forced into Relay TOTP', async () => {
    expect((await get('/identity/routing', partCookie)).body.gate)
      .toBe('ok');
    h.clock.advance(180 * MIN);
    expect((await get('/identity/routing', partCookie)).body.gate)
      .toBe('ok');
    expect((await get('/identity/sessions', partCookie)).status).toBe(200);
  });

  it('heartbeat is rate limited per session', async () => {
    // Owner is soft-locked by now; unlock first, then flood.
    const unlock = await post('/identity/session/unlock', ownerCookie, {
      code: h.totpCode('owner@example.test'),
    });
    expect(unlock.status).toBe(200);
    let last = 0;
    for (let i = 0; i < 31; i++) {
      last = (await post('/identity/session/activity', ownerCookie, {}))
        .status;
    }
    expect(last).toBe(429);
  });
});
