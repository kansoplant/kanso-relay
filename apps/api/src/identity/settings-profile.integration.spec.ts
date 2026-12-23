/**
 * Integration (Settings S4): personal profile + own-account
 * security over real cookie sessions — display name, password
 * change with other-session revocation, TOTP disable landing
 * Owner in enroll-only then re-enrollment, backup-code
 * regeneration shown once, passwordless Google-only account,
 * dual credential / CSRF / cross-user field rejection, library
 * account routes staying 404, step-up expiry, sensitive rate
 * limit, audit without secrets. Simulated accounts only.
 */
import {
  HEADERS, cookieJar, createIdentityHarness, generateTotp,
  type IdentityHarness,
} from '../../test/identity-harness';

type Json = Record<string, never>;

describe('settings profile integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let partCookie: string;
  let monitorCookie: string;
  const auditRows: Array<Record<string, unknown>> = [];
  const base = '/identity/settings/profile';

  const req = async (method: string, path: string,
    options: {
      cookie?: string; body?: unknown;
      headers?: Record<string, string>;
    } = {}) => {
    const res = await fetch(`${h.base}${path}`, {
      method,
      headers: { ...HEADERS, ...options.headers,
        ...(options.cookie ? { cookie: options.cookie } : {}) },
      body: options.body === undefined
        ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json & {
      error?: { details?: { identityCode?: string; field?: string } };
    };
    const retry = await h.retrySensitive({
      cookie: options.cookie, method, path, body: options.body,
      headers: (options as { headers?: Record<string, string> }).headers,
      firstBody: body,
    });
    if (retry) {
      return retry as unknown as {
        status: number; body: typeof body; headers: Headers; res: Response;
      };
    }
    return { status: res.status, body, res };
  };
  const code = (r: { body: { error?: { details?: { identityCode?: string } } } }) =>
    r.body.error?.details?.identityCode;

  beforeAll(async () => {
    h = await createIdentityHarness({
      audit: {
        record: async (input) => { auditRows.push(input); },
      },
    });
    await h.seedUser({
      email: 'owner@example.test', password: 'OwnerPass123!',
      role: 'owner',
    });
    await h.seedUser({
      email: 'part@example.test', password: 'PartPass123!',
      role: 'participant',
    });
    await h.seedUser({
      email: 'monitor@example.test', password: 'MonitorPass123!',
      role: 'monitor',
    });
    await h.seedUser({
      email: 'google-admin@example.test', role: 'admin',
    });
    ownerCookie = await h.managerCookie(
      'owner@example.test', 'OwnerPass123!');
    for (const [email, password] of [
      ['part@example.test', 'PartPass123!'],
      ['monitor@example.test', 'MonitorPass123!'],
    ] as const) {
      const signIn = await req('POST', '/api/auth/sign-in/email', {
        body: { email, password },
      });
      if (email.startsWith('part')) partCookie = cookieJar(signIn.res);
      else monitorCookie = cookieJar(signIn.res);
    }
  });

  afterAll(async () => { await h.close(); });

  it('profile read + display-name update; email/role read-only', async () => {
    const profile = await req('GET', base, { cookie: ownerCookie });
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({
      email: 'owner@example.test', role: 'owner',
      hasPassword: true, totpVerified: true, totpRequired: true,
    });
    const updated = await req('PATCH', base, {
      cookie: ownerCookie, body: { displayName: '  Anh   Trần  ' },
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ displayName: 'Anh Trần' });
    ownerCookie = cookieJar(updated.res) || ownerCookie;
    const reread = await req('GET', base, { cookie: ownerCookie });
    expect(reread.body).toMatchObject({ displayName: 'Anh Trần' });
    for (const body of [
      { displayName: 'X', email: 'evil@example.test' },
      { displayName: 'X', role: 'owner' },
      { displayName: 'X', userId: 'victim' },
    ]) {
      const rejected = await req('PATCH', base, {
        cookie: partCookie, body,
      });
      expect(rejected.status).toBe(422);
    }
    const own = await req('GET', base, { cookie: partCookie });
    expect(own.body).toMatchObject({
      email: 'part@example.test', role: 'participant',
      totpVerified: false, totpRequired: false,
    });
  });

  it('dual credential, bearer-only, anonymous and CSRF rejected', async () => {
    const dual = await req('GET', base, {
      cookie: ownerCookie,
      headers: { authorization: 'Bearer kv_simulated' },
    });
    expect(dual.status).toBe(403);
    expect(code(dual)).toBe('dual_credential_rejected');
    const bearer = await req('GET', base, {
      headers: { authorization: 'Bearer kr_simulated' },
    });
    expect(bearer.status).toBe(401);
    expect((await req('GET', base)).status).toBe(401);
    const csrf = await req('POST', `${base}/change-password`, {
      cookie: ownerCookie,
      headers: { origin: 'https://evil.example.test' },
      body: {
        currentPassword: 'OwnerPass123!',
        newPassword: 'OwnerNew123!',
      },
    });
    expect(csrf.status).toBe(403);
  });

  it('library account routes stay exact 404 (wrapper only)', async () => {
    for (const path of [
      '/api/auth/change-password',
      '/api/auth/update-user',
      '/api/auth/two-factor/disable',
      '/api/auth/two-factor/generate-backup-codes',
    ]) {
      const res = await req('POST', path, {
        cookie: ownerCookie, body: {},
      });
      expect(res.status).toBe(404);
      expect(code(res)).toBe('route_not_allowlisted');
    }
  });

  it('password change revokes other sessions, old password dies', async () => {
    const second = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    const secondCookie = cookieJar(second.res);
    const wrong = await req('POST', `${base}/change-password`, {
      cookie: partCookie,
      body: {
        currentPassword: 'WrongPass123!',
        newPassword: 'PartNew123!',
      },
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error?.details?.field).toBe('currentPassword');
    const changed = await req('POST', `${base}/change-password`, {
      cookie: partCookie,
      body: {
        currentPassword: 'PartPass123!',
        newPassword: 'PartNew123!',
      },
    });
    expect(changed.status).toBe(200);
    partCookie = cookieJar(changed.res) || partCookie;
    expect((await req('GET', base, { cookie: partCookie })).status)
      .toBe(200);
    expect((await req('GET', base, { cookie: secondCookie })).status)
      .toBe(401);
    const oldSignIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    expect(oldSignIn.status).not.toBe(200);
  });

  it('backup codes regenerate once; audit carries no secret', async () => {
    const noPassword = await req('POST', `${base}/totp/backup-codes`, {
      cookie: ownerCookie, body: {},
    });
    expect(noPassword.status).toBe(422);
    expect(code(noPassword)).toBe('profile_password_required');
    const regen = await req('POST', `${base}/totp/backup-codes`, {
      cookie: ownerCookie, body: { password: 'OwnerPass123!' },
    });
    expect(regen.status).toBe(200);
    const codes = (regen.body as unknown as { backupCodes: string[] })
      .backupCodes;
    expect(codes.length).toBeGreaterThanOrEqual(8);
    const auditJson = JSON.stringify(auditRows);
    expect(auditJson).toContain('identity.backup_codes_regenerate');
    expect(auditJson).toContain('identity.password_change');
    for (const secret of [...codes, 'OwnerPass123!', 'PartNew123!']) {
      expect(auditJson).not.toContain(secret);
    }
  });

  it('passwordless Google admin: proof-only TOTP actions', async () => {
    h.setMockEmail('google-admin@example.test');
    const oauth = await h.oauthFlow();
    let cookie = oauth.cookie;
    const enable = await req('POST', '/api/auth/two-factor/enable', {
      cookie, body: {},
    });
    expect(enable.status).toBe(200);
    const secret = new URL(
      (enable.body as unknown as { totpURI: string }).totpURI,
    ).searchParams.get('secret') as string;
    const stepUp = await req('POST', '/identity/step-up', {
      cookie, body: { code: generateTotp(secret) },
    });
    expect(stepUp.status).toBe(200);
    cookie = cookieJar(stepUp.res) || cookie;
    h.registerManager(cookie, 'google-admin@example.test', secret);
    const profile = await req('GET', base, { cookie });
    expect(profile.body).toMatchObject({
      hasPassword: false, totpVerified: true, totpRequired: true,
    });
    const change = await req('POST', `${base}/change-password`, {
      cookie,
      body: {
        currentPassword: 'Whatever123!',
        newPassword: 'GoogleNew123!',
      },
    });
    expect(change.status).toBe(409);
    expect(code(change)).toBe('profile_no_password');
    const regen = await req('POST', `${base}/totp/backup-codes`, {
      cookie, body: {},
    });
    expect(regen.status).toBe(200);
  });

  it('TOTP disable: Owner lands enroll-only, re-enroll restores', async () => {
    const wrong = await req('POST', `${base}/totp/disable`, {
      cookie: ownerCookie, body: { password: 'WrongPass123!' },
    });
    expect(wrong.status).toBe(422);
    const disabled = await req('POST', `${base}/totp/disable`, {
      cookie: ownerCookie, body: { password: 'OwnerPass123!' },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({
      totpVerified: false, totpRequired: true,
    });
    ownerCookie = cookieJar(disabled.res) || ownerCookie;
    const blocked = await req('GET', base, { cookie: ownerCookie });
    expect(blocked.status).toBe(403);
    expect(code(blocked)).toBe('totp_enrollment_required');
    const enable = await req('POST', '/api/auth/two-factor/enable', {
      cookie: ownerCookie, body: { password: 'OwnerPass123!' },
    });
    expect(enable.status).toBe(200);
    const secret = new URL(
      (enable.body as unknown as { totpURI: string }).totpURI,
    ).searchParams.get('secret') as string;
    const stepUp = await req('POST', '/identity/step-up', {
      cookie: ownerCookie, body: { code: generateTotp(secret) },
    });
    expect(stepUp.status).toBe(200);
    ownerCookie = cookieJar(stepUp.res) || ownerCookie;
    const profile = await req('GET', base, { cookie: ownerCookie });
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ totpVerified: true });
    // Past 5 minutes Gate A still holds; the sensitive action
    // asks for a Gate B code in place instead of a fresh proof.
    h.clock.advance(6 * 60 * 1000);
    expect((await req('GET', base, { cookie: ownerCookie })).status)
      .toBe(200);
    const raw = await fetch(`${h.base}${base}/totp/backup-codes`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ password: 'OwnerPass123!' }),
    });
    expect(raw.status).toBe(403);
    const rawBody = (await raw.json()) as {
      error: { details: { identityCode: string } };
    };
    expect(rawBody.error.details.identityCode)
      .toBe('sensitive_confirmation_required');
  });

  it('sensitive rate limit: 429 + Retry-After, no mutation', async () => {
    let last: Awaited<ReturnType<typeof req>> | null = null;
    for (let i = 0; i < 11; i++) {
      last = await req('POST', `${base}/totp/backup-codes`, {
        cookie: monitorCookie, body: { password: 'MonitorPass123!' },
      });
      if (i < 10) expect(last.status).toBe(409);
    }
    expect(last?.status).toBe(429);
    expect(last?.res.headers.get('retry-after')).toBeTruthy();
  });
});
