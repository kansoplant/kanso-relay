/**
 * Integration (Settings S2): Owner-only agent/token administration
 * over real cookie sessions — happy path, Admin/Participant
 * denied on every endpoint, dual credential, CSRF, step-up
 * expiry, cross-tenant 404s, scope smuggling. Simulated
 * accounts only; memory store behind the same HTTP contract.
 */
import {
  HEADERS, cookieJar, createIdentityHarness, type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('settings agents integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let adminCookie: string;
  let partCookie: string;
  let foreignCookie: string;
  let agentId: string;
  let tokenId: string;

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
    await h.seedUser({
      email: 'owner-b@example.test', password: 'OwnerBPass123!',
      role: 'owner', organizationId: ORG_B,
    });
    ownerCookie = await h.managerCookie('owner@example.test', 'OwnerPass123!');
    adminCookie = await h.managerCookie('admin@example.test', 'AdminPass123!');
    foreignCookie = await h.managerCookie('owner-b@example.test', 'OwnerBPass123!');
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    partCookie = cookieJar(signIn.res);
  });

  afterAll(async () => { await h.close(); });

  it('owner creates, lists, suspends/reactivates an agent', async () => {
    const created = await req('POST', `${base}/agents`, {
      cookie: ownerCookie,
      body: { handle: 'muse-settings', displayName: 'Settings Agent' },
    });
    expect(created.status).toBe(201);
    agentId = created.body.id as unknown as string;
    expect(created.body).toMatchObject({
      handle: 'muse-settings', status: 'active',
    });
    const list = await req('GET', `${base}/agents`, { cookie: ownerCookie });
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    const suspended = await req(
      'POST', `${base}/agents/${agentId}/suspend`,
      { cookie: ownerCookie, body: {} });
    expect(suspended.body).toMatchObject({ status: 'suspended' });
    const back = await req(
      'POST', `${base}/agents/${agentId}/reactivate`,
      { cookie: ownerCookie, body: {} });
    expect(back.body).toMatchObject({ status: 'active' });
    const duplicate = await req('POST', `${base}/agents`, {
      cookie: ownerCookie, body: { handle: 'muse-settings' },
    });
    expect(duplicate.status).toBe(409);
  });

  it('owner issues (once), lists prefix-only, rotates, revokes', async () => {
    const issued = await req('POST', `${base}/agents/${agentId}/tokens`, {
      cookie: ownerCookie, body: {},
    });
    expect(issued.status).toBe(201);
    tokenId = issued.body.tokenId as unknown as string;
    expect(issued.body.token).toMatch(/^kr_[0-9a-f]{64}$/);
    expect(issued.body.scope).toBe('messaging');
    const list = await req('GET', `${base}/agents/${agentId}/tokens`,
      { cookie: ownerCookie });
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(issued.body.token);
    expect((list.body.data as unknown[])[0]).toMatchObject({
      tokenPrefix: issued.body.tokenPrefix, status: 'active',
    });
    const rotated = await req('POST', `${base}/tokens/${tokenId}/rotate`, {
      cookie: ownerCookie, body: {},
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body.rotatedTokenId).toBe(tokenId);
    tokenId = rotated.body.tokenId as unknown as string;
    const revoked = await req('POST', `${base}/tokens/${tokenId}/revoke`, {
      cookie: ownerCookie, body: {},
    });
    expect(revoked.body).toMatchObject({ status: 'revoked' });
    const again = await req('POST', `${base}/tokens/${tokenId}/revoke`, {
      cookie: ownerCookie, body: {},
    });
    expect(again.status).toBe(200);
    expect(h.settingsAgentsStore.auditLog().map((a) => a.action))
      .toEqual(expect.arrayContaining([
        'agent.create', 'agent.suspend', 'agent.update',
        'token.issue', 'token.rotate', 'token.revoke',
      ]));
    expect(JSON.stringify(h.settingsAgentsStore.auditLog()))
      .not.toContain(rotated.body.token);
  });

  it('admin and participant are denied on every endpoint', async () => {
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `${base}/agents`],
      ['POST', `${base}/agents`, { handle: 'muse-nope' }],
      ['GET', `${base}/agents/${agentId}`],
      ['POST', `${base}/agents/${agentId}/suspend`, {}],
      ['POST', `${base}/agents/${agentId}/reactivate`, {}],
      ['GET', `${base}/agents/${agentId}/tokens`],
      ['POST', `${base}/agents/${agentId}/tokens`, {}],
      ['POST', `${base}/tokens/${tokenId}/rotate`, {}],
      ['POST', `${base}/tokens/${tokenId}/revoke`, {}],
    ];
    for (const cookie of [adminCookie, partCookie]) {
      for (const [method, path, body] of calls) {
        const res = await req(method, path, { cookie, body });
        expect(res.status).toBe(403);
        expect(code(res)).toBe('settings_agents_forbidden');
      }
    }
    expect(h.settingsAgentsStore.hasAgentHandle('muse-nope')).toBe(false);
  });

  it('credential rules: none 401, Bearer-only 401, dual 403, CSRF 403', async () => {
    expect((await req('GET', `${base}/agents`)).status).toBe(401);
    const bearer = await req('GET', `${base}/agents`, {
      headers: { authorization: 'Bearer kr_simulated' },
    });
    expect(bearer.status).toBe(401);
    const dual = await req('GET', `${base}/agents`, {
      cookie: ownerCookie,
      headers: { authorization: 'Bearer kr_simulated' },
    });
    expect(dual.status).toBe(403);
    expect(code(dual)).toBe('dual_credential_rejected');
    const csrf = await req('POST', `${base}/agents`, {
      cookie: ownerCookie, body: { handle: 'muse-csrf' },
      headers: { origin: 'https://evil.example.test' },
    });
    expect(csrf.status).toBe(403);
    expect(code(csrf)).toBe('csrf_origin_rejected');
    expect(h.settingsAgentsStore.hasAgentHandle('muse-csrf')).toBe(false);
  });

  it('scope smuggling is 422 and issues nothing', async () => {
    const res = await req('POST', `${base}/agents/${agentId}/tokens`, {
      cookie: ownerCookie, body: { scope: 'admin' },
    });
    expect(res.status).toBe(422);
    expect(res.body.error?.details?.field).toBe('scope');
  });

  it('admin token rotate is 403 stable code, nothing issued/audited', async () => {
    const legacyAgent = h.settingsAgentsStore.seedAgent(
      DEFAULT_ORGANIZATION_ID, 'muse-legacy-admin');
    const legacy = h.settingsAgentsStore.seedToken(
      legacyAgent, { scope: 'admin' });
    const auditsBefore = h.settingsAgentsStore.auditLog().length;
    const res = await req('POST', `${base}/tokens/${legacy.id}/rotate`, {
      cookie: ownerCookie, body: {},
    });
    expect(res.status).toBe(403);
    expect(code(res)).toBe('settings_admin_token_rotate_forbidden');
    expect(res.body.token).toBeUndefined();
    const list = await req(
      'GET', `${base}/agents/${legacyAgent.id}/tokens`,
      { cookie: ownerCookie });
    expect(list.body.data).toHaveLength(1);
    expect((list.body.data as unknown[])[0]).toMatchObject({
      id: legacy.id, scope: 'admin', status: 'active',
    });
    expect(h.settingsAgentsStore.auditLog()).toHaveLength(auditsBefore);
    // Revoke of the admin token in Settings stays allowed.
    const revoked = await req('POST', `${base}/tokens/${legacy.id}/revoke`, {
      cookie: ownerCookie, body: {},
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({
      scope: 'admin', status: 'revoked',
    });
  });

  it('cross-tenant agent/token are 404, foreign list is separate', async () => {
    const created = await req('POST', `${base}/agents`, {
      cookie: foreignCookie, body: { handle: 'muse-foreign' },
    });
    expect(created.status).toBe(201);
    const foreignId = created.body.id as unknown as string;
    const issued = await req('POST', `${base}/agents/${foreignId}/tokens`, {
      cookie: foreignCookie, body: {},
    });
    const foreignToken = issued.body.tokenId as unknown as string;
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `${base}/agents/${foreignId}`],
      ['POST', `${base}/agents/${foreignId}/suspend`, {}],
      ['GET', `${base}/agents/${foreignId}/tokens`],
      ['POST', `${base}/agents/${foreignId}/tokens`, {}],
      ['POST', `${base}/tokens/${foreignToken}/rotate`, {}],
      ['POST', `${base}/tokens/${foreignToken}/revoke`, {}],
    ];
    for (const [method, path, body] of calls) {
      const res = await req(method, path, { cookie: ownerCookie, body });
      expect(res.status).toBe(404);
    }
    const list = await req('GET', `${base}/agents`, { cookie: ownerCookie });
    expect(JSON.stringify(list.body)).not.toContain('muse-foreign');
    expect(DEFAULT_ORGANIZATION_ID).not.toBe(ORG_B);
  });

  it('past 5 minutes reads stay open; token issue needs Gate B code', async () => {
    h.clock.advance(6 * 60 * 1000);
    const list = await req('GET', `${base}/agents`,
      { cookie: ownerCookie });
    expect(list.status).toBe(200);
    // Raw attempt without confirmation: blocked, nothing issued.
    const raw = await fetch(`${h.base}${base}/agents/${agentId}/tokens`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: '{}',
    });
    expect(raw.status).toBe(403);
    const rawBody = (await raw.json()) as {
      error: { details: { identityCode: string } };
    };
    expect(rawBody.error.details.identityCode)
      .toBe('sensitive_confirmation_required');
    // In-place confirmation (harness req) issues exactly once.
    const issued = await req(
      'POST', `${base}/agents/${agentId}/tokens`,
      { cookie: ownerCookie, body: {} });
    expect(issued.status).toBe(201);
  });
});
