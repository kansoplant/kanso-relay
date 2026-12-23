/**
 * Integration: invite-only sign-up, same-email Google linking,
 * stranger rejection, privileged Google gate, enroll-only
 * Google-only admin, step-up freshness/isolation, route negatives.
 * Memory adapter + mock Google; simulated accounts only.
 */
import {
  HEADERS,
  cookieJar,
  createIdentityHarness,
  generateTotp,
  type IdentityHarness,
} from '../../test/identity-harness';

describe('identity integration (gate + linking)', () => {
  let h: IdentityHarness;
  let ownerId: string;
  let ownerTotpSecret: string;
  let ownerCookie: string;
  let ownerBackupCodes: string[] = [];

  beforeAll(async () => {
    h = await createIdentityHarness();
    ownerId = await h.seedUser({
      email: 'owner@example.test',
      password: 'OwnerPass123!',
      role: 'owner',
    });
    await h.seedUser({ email: 'admin@example.test', role: 'admin' });
  });
  afterAll(async () => h.close());

  const me = async (cookie: string) => {
    const res = await fetch(`${h.base}/identity/me`, {
      headers: { ...HEADERS, cookie },
    });
    return { status: res.status, body: (await res.json()) as Record<string, never> };
  };

  it('blocks free sign-up at the allowlist and in the library', async () => {
    const res = await fetch(`${h.base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({
        email: 'stranger@example.test',
        password: 'StrangerPass123!',
        name: 'S',
        role: 'owner',
      }),
    });
    expect(res.status).toBe(404);
    expect(h.db.user).toHaveLength(2);
  });

  it('non-allowlisted library routes are exact 404s', async () => {
    for (const path of [
      '/api/auth/delete-user',
      '/api/auth/change-email',
      '/api/auth/unlink-account',
      '/api/auth/get-access-token',
      '/api/auth/list-sessions',
      '/api/auth/admin/list-users',
      '/api/auth/organization/list',
      '/api/auth/request-password-reset',
      '/api/auth/reset-password',
    ]) {
      const res = await fetch(`${h.base}${path}`, {
        method: 'POST',
        headers: HEADERS,
        body: '{}',
      });
      expect([path, res.status]).toEqual([path, 404]);
    }
  });

  it('owner password sign-in is enroll-only until TOTP verify', async () => {
    const res = await fetch(`${h.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ email: 'owner@example.test', password: 'OwnerPass123!' }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).not.toMatch(/session_data/);
    ownerCookie = cookieJar(res);

    const mine = await me(ownerCookie);
    expect(mine.body).toMatchObject({ role: 'owner', gate: 'totp_enrollment_required' });
    const sessions = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie: ownerCookie },
    });
    expect(sessions.status).toBe(403);

    const enable = await fetch(`${h.base}/api/auth/two-factor/enable`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    const enableBody = (await enable.json()) as { backupCodes: string[]; totpURI: string };
    expect(enable.status).toBe(200);
    expect(enableBody.backupCodes).toHaveLength(10);
    ownerBackupCodes = enableBody.backupCodes;
    ownerTotpSecret = new URL(enableBody.totpURI).searchParams.get('secret') as string;
    expect(ownerTotpSecret).toBeTruthy();

    const wrong = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ code: '000000' }),
    });
    expect(wrong.status).toBe(401);
    expect((await me(ownerCookie)).body.gate).toBe('totp_enrollment_required');

    const stepUp = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ code: generateTotp(ownerTotpSecret) }),
    });
    expect(stepUp.status).toBe(200);
    ownerCookie = cookieJar(stepUp) || ownerCookie;
    expect((await me(ownerCookie)).body).toMatchObject({
      role: 'owner',
      totpVerified: true,
      gate: 'ok',
    });
  });

  it('email sign-in with TOTP enabled challenges, one code entry passes gate', async () => {
    const res = await fetch(`${h.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ email: 'owner@example.test', password: 'OwnerPass123!' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { twoFactorRedirect?: boolean };
    expect(body.twoFactorRedirect).toBe(true);
    const challengeCookie = cookieJar(res);
    expect(challengeCookie).toBeTruthy();

    const wrong = await fetch(`${h.base}/identity/sign-in/verify-code`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: challengeCookie },
      body: JSON.stringify({ code: '000000', method: 'totp' }),
    });
    expect(wrong.status).toBe(401);

    const verified = await fetch(`${h.base}/identity/sign-in/verify-code`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: challengeCookie },
      body: JSON.stringify({ code: ownerBackupCodes[0], method: 'backup-code' }),
    });
    expect(verified.status).toBe(200);
    const cookie = cookieJar(verified);
    expect(cookie).toContain('session_token');
    // Single code entry: Relay step-up proof already recorded.
    expect((await me(cookie)).body).toMatchObject({ role: 'owner', gate: 'ok' });
  });

  it('same-email Google links one user; privileged gate needs step-up', async () => {
    h.setMockEmail('owner@example.test');
    const flow = await h.oauthFlow();
    expect(flow.cookie).toContain('session_token');
    expect(h.db.user).toHaveLength(2);
    expect(
      h.db.account.some(
        (a) => a.providerId === 'mockgoogle' && a.userId === ownerId,
      ),
    ).toBe(true);

    // Google session alone is not MFA proof (spec §4.2).
    expect((await me(flow.cookie)).body.gate).toBe('step_up_required');
    const bypass = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie: flow.cookie, 'x-step-up': 'true', 'x-role': 'participant' },
    });
    expect(bypass.status).toBe(403);

    const stepUp = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: flow.cookie },
      body: JSON.stringify({ code: generateTotp(ownerTotpSecret) }),
    });
    expect(stepUp.status).toBe(200);
    const cookie = cookieJar(stepUp) || flow.cookie;
    expect((await me(cookie)).body.gate).toBe('ok');

    // Proof isolation: a second Google session has no proof.
    const flow2 = await h.oauthFlow();
    expect((await me(flow2.cookie)).body.gate).toBe('step_up_required');
    expect((await me(cookie)).body.gate).toBe('ok');

    // No 5-minute freshness window (ADR-0028): +6 minutes on the
    // Relay clock, Gate A assurance still holds for chat.
    h.clock.advance(6 * 60 * 1000);
    expect((await me(cookie)).body.gate).toBe('ok');
    const renew = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie },
      body: JSON.stringify({ code: generateTotp(ownerTotpSecret) }),
    });
    expect(renew.status).toBe(200);
    const renewed = cookieJar(renew) || cookie;
    expect((await me(renewed)).body.gate).toBe('ok');
    ownerCookie = renewed;
  });

  it('Google-only admin enrolls TOTP passwordless, enroll-only until verify', async () => {
    h.setMockEmail('admin@example.test');
    const flow = await h.oauthFlow();
    expect(flow.cookie).toContain('session_token');
    expect((await me(flow.cookie)).body).toMatchObject({
      role: 'admin',
      gate: 'totp_enrollment_required',
    });
    const sessions = await fetch(`${h.base}/identity/sessions`, {
      headers: { ...HEADERS, cookie: flow.cookie },
    });
    expect(sessions.status).toBe(403);

    const enable = await fetch(`${h.base}/api/auth/two-factor/enable`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: flow.cookie },
      body: '{}',
    });
    const enableBody = (await enable.json()) as { backupCodes: string[]; totpURI: string };
    expect(enable.status).toBe(200);
    expect(enableBody.backupCodes).toHaveLength(10);
    const secret = new URL(enableBody.totpURI).searchParams.get('secret') as string;

    const wrong = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: flow.cookie },
      body: JSON.stringify({ code: '000000' }),
    });
    expect(wrong.status).toBe(401);
    expect((await me(flow.cookie)).body.gate).toBe('totp_enrollment_required');

    const stepUp = await fetch(`${h.base}/identity/step-up`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: flow.cookie },
      body: JSON.stringify({ code: generateTotp(secret) }),
    });
    expect(stepUp.status).toBe(200);
    const cookie = cookieJar(stepUp) || flow.cookie;
    expect((await me(cookie)).body).toMatchObject({ role: 'admin', gate: 'ok' });
  });

  it('credential user still needs password for TOTP URI (allowPasswordless scope)', async () => {
    const noPassword = await fetch(`${h.base}/api/auth/two-factor/get-totp-uri`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: '{}',
    });
    expect(noPassword.status).toBe(400);
    const withPassword = await fetch(`${h.base}/api/auth/two-factor/get-totp-uri`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    expect(withPassword.status).toBe(200);
  });

  it('stranger Google creates no account', async () => {
    h.setMockEmail('stranger@example.test');
    const flow = await h.oauthFlow();
    expect(flow.signupDisabled).toBe(true);
    expect(h.db.user).toHaveLength(2);
  });

  it('role change clears step-up proof (no inherited authority)', async () => {
    await h.store.setRole(
      (await me(ownerCookie)).body.organizationId,
      ownerId,
      'participant',
    );
    expect((await me(ownerCookie)).body).toMatchObject({
      role: 'participant',
      gate: 'ok',
    });
    await h.store.setRole(
      (await me(ownerCookie)).body.organizationId,
      ownerId,
      'owner',
    );
    expect((await me(ownerCookie)).body.gate).toBe('step_up_required');
  });
});
