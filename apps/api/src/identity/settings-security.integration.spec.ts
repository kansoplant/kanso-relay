/**
 * Integration (Settings S3a/S3b): allowlist Owner-only, audit
 * Owner+Admin, system-security Owner-only over real cookie
 * sessions — default-open transitions, Admin/Participant/Monitor
 * denied per endpoint, dual credential, CSRF, cross-tenant 404,
 * step-up expiry. Simulated accounts only; memory store behind
 * the same HTTP contract.
 */
import {
  HEADERS, cookieJar, createIdentityHarness, type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('settings security integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let adminCookie: string;
  let partCookie: string;
  let monitorCookie: string;
  let foreignCookie: string;
  let senderId: string;
  let recipientId: string;
  let foreignAgentId: string;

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
  const base = '/identity/settings';

  beforeAll(async () => {
    h = await createIdentityHarness();
    await h.seedUser({ email: 'owner@example.test', password: 'OwnerPass123!', role: 'owner' });
    await h.seedUser({ email: 'admin@example.test', password: 'AdminPass123!', role: 'admin' });
    await h.seedUser({ email: 'part@example.test', password: 'PartPass123!', role: 'participant' });
    await h.seedUser({ email: 'monitor@example.test', password: 'MonitorPass123!', role: 'monitor' });
    await h.seedUser({
      email: 'owner-b@example.test', password: 'OwnerBPass123!',
      role: 'owner', organizationId: ORG_B,
    });
    ownerCookie = await h.managerCookie('owner@example.test', 'OwnerPass123!');
    adminCookie = await h.managerCookie('admin@example.test', 'AdminPass123!');
    foreignCookie = await h.managerCookie('owner-b@example.test', 'OwnerBPass123!');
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
    senderId = h.settingsAgentsStore
      .seedAgent(DEFAULT_ORGANIZATION_ID, 'muse-sender').id;
    recipientId = h.settingsAgentsStore
      .seedAgent(DEFAULT_ORGANIZATION_ID, 'muse-recipient').id;
    foreignAgentId = h.settingsAgentsStore
      .seedAgent(ORG_B, 'muse-foreign').id;
  });

  afterAll(async () => { await h.close(); });

  it('owner add/list/remove with default-open counts + audit rows', async () => {
    const added = await req('POST', `${base}/allowlist`, {
      cookie: ownerCookie,
      body: { senderAgentId: senderId, recipientAgentId: recipientId },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      senderHandle: 'muse-sender', recipientHandle: 'muse-recipient',
      senderEntryCount: 1, isLastForSender: true,
    });
    const duplicate = await req('POST', `${base}/allowlist`, {
      cookie: ownerCookie,
      body: { senderAgentId: senderId, recipientAgentId: recipientId },
    });
    expect(duplicate.status).toBe(409);
    const list = await req('GET', `${base}/allowlist`, {
      cookie: ownerCookie,
    });
    expect(list.body.total).toBe(1);
    expect(list.body.senderCounts).toEqual([{
      senderAgentId: senderId, senderEntryCount: 1,
    }]);
    const pair = await req(
      'GET',
      `${base}/allowlist?senderAgentId=${senderId}` +
        `&recipientAgentId=${recipientId}&limit=1`,
      { cookie: ownerCookie });
    expect(pair.status).toBe(200);
    expect(pair.body.total).toBe(1);

    const audit = await req(
      'GET', `${base}/audit-logs?action=allowlist.add`,
      { cookie: adminCookie });
    expect(audit.status).toBe(200);
    expect(audit.body.total).toBe(1);
    const row = (audit.body.data as unknown as Array<Record<string, unknown>>)[0];
    expect(row).toMatchObject({
      action: 'allowlist.add', targetType: 'allowlist',
    });
    expect(row).not.toHaveProperty('metadata');
    expect(row).not.toHaveProperty('outcome');

    const removed = await req(
      'DELETE', `${base}/allowlist/${senderId}/${recipientId}`,
      { cookie: ownerCookie });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({
      removed: true, senderEntryCount: 0,
    });
    const again = await req(
      'DELETE', `${base}/allowlist/${senderId}/${recipientId}`,
      { cookie: ownerCookie });
    expect(again.body).toMatchObject({
      removed: false, senderEntryCount: 0,
    });
    expect(h.settingsSecurityStore.auditLog().map((a) => a.action))
      .toEqual(['allowlist.add', 'allowlist.remove']);
  });

  it('role matrix: admin audit-only, participant/monitor nothing', async () => {
    const allowlistCalls: Array<[string, string, unknown?]> = [
      ['GET', `${base}/allowlist`],
      ['POST', `${base}/allowlist`,
        { senderAgentId: senderId, recipientAgentId: recipientId }],
      ['DELETE', `${base}/allowlist/${senderId}/${recipientId}`],
    ];
    for (const cookie of [adminCookie, partCookie, monitorCookie]) {
      for (const [method, path, body] of allowlistCalls) {
        const res = await req(method, path, { cookie, body });
        expect(res.status).toBe(403);
        expect(code(res)).toBe('settings_allowlist_forbidden');
      }
      const security = await req('GET', `${base}/system-security`, {
        cookie,
      });
      expect(security.status).toBe(403);
      expect(code(security)).toBe('settings_security_forbidden');
    }
    for (const cookie of [partCookie, monitorCookie]) {
      const audit = await req('GET', `${base}/audit-logs`, { cookie });
      expect(audit.status).toBe(403);
      expect(code(audit)).toBe('settings_audit_forbidden');
    }
    expect((await req('GET', `${base}/audit-logs`, {
      cookie: adminCookie,
    })).status).toBe(200);
    const security = await req('GET', `${base}/system-security`, {
      cookie: ownerCookie,
    });
    expect(security.status).toBe(200);
    expect(security.body).toMatchObject({
      sessionPolicy: {
        rememberDeviceDays: 30,
        totpRequiredRoles: ['owner', 'admin'],
      },
      viewerFallback: { readOnly: true },
    });
  });

  it('credential rules: none 401, Bearer-only 401, dual 403, CSRF 403', async () => {
    expect((await req('GET', `${base}/allowlist`)).status).toBe(401);
    expect((await req('GET', `${base}/audit-logs`, {
      headers: { authorization: 'Bearer <redacted>' },
    })).status).toBe(401);
    const dual = await req('GET', `${base}/system-security`, {
      cookie: ownerCookie,
      headers: { authorization: 'Bearer <redacted>' },
    });
    expect(dual.status).toBe(403);
    expect(code(dual)).toBe('dual_credential_rejected');
    const csrf = await req('POST', `${base}/allowlist`, {
      cookie: ownerCookie,
      headers: { origin: 'https://evil.example.test' },
      body: { senderAgentId: senderId, recipientAgentId: recipientId },
    });
    expect(csrf.status).toBe(403);
    expect(code(csrf)).toBe('csrf_origin_rejected');
    const csrfDelete = await req(
      'DELETE', `${base}/allowlist/${senderId}/${recipientId}`, {
      cookie: ownerCookie,
        headers: { origin: 'https://evil.example.test' },
      });
    expect(csrfDelete.status).toBe(403);
  });

  it('cross-tenant agents 404, foreign audit/allowlist separate', async () => {
    const addForeign = await req('POST', `${base}/allowlist`, {
      cookie: ownerCookie,
      body: { senderAgentId: senderId, recipientAgentId: foreignAgentId },
    });
    expect(addForeign.status).toBe(404);
    const foreignList = await req('GET', `${base}/allowlist`, {
      cookie: foreignCookie,
    });
    expect(foreignList.body.total).toBe(0);
    const foreignAudit = await req('GET', `${base}/audit-logs`, {
      cookie: foreignCookie,
    });
    expect(foreignAudit.body.total).toBe(0);
    const keyword = await req(
      'GET', `${base}/audit-logs?keyword=allowlist`,
      { cookie: ownerCookie });
    expect(keyword.status).toBe(422);
  });

  it('past 5 minutes allowlist reads open; audit view needs Gate B code', async () => {
    h.clock.advance(6 * 60 * 1000);
    expect((await req('GET', `${base}/allowlist`, {
      cookie: ownerCookie,
    })).status).toBe(200);
    // Nhật ký is sensitive: raw view is blocked and leaks no rows.
    const raw = await fetch(`${h.base}${base}/audit-logs`, {
      headers: { ...HEADERS, cookie: adminCookie },
    });
    expect(raw.status).toBe(403);
    const rawBody = (await raw.json()) as {
      error: { details: { identityCode: string } };
      items?: unknown[];
    };
    expect(rawBody.error.details.identityCode)
      .toBe('sensitive_confirmation_required');
    expect(rawBody.items).toBeUndefined();
    // Confirm in place, then the same view succeeds once.
    const audit = await req('GET', `${base}/audit-logs`, {
      cookie: adminCookie,
    });
    expect(audit.status).toBe(200);
    const replay = await fetch(`${h.base}${base}/audit-logs`, {
      headers: { ...HEADERS, cookie: adminCookie },
    });
    expect(replay.status).toBe(403);
  });
});
