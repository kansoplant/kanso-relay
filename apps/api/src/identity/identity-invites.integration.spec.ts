/**
 * Integration (Slice 2): invite authority matrix, transactional
 * outbox to a capturing sender (simulated mailbox), password +
 * Google acceptance with exact-email binding, resend rotation,
 * revoke/expire, cross-tenant negatives, members list, rate
 * limit, and a log scan proving no token/email is logged.
 * Memory adapter + mock Google; simulated accounts only.
 */
import {
  HEADERS,
  cookieJar,
  createIdentityHarness,
  type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('identity invites integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let adminCookie: string;
  let participantCookie: string;
  const sentMails: Array<{ to: string; actionUrl: string }> = [];
  const logLines: string[] = [];
  const consoleSpies: jest.SpyInstance[] = [];

  const req = async (
    method: string, path: string,
    options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const res = await fetch(`${h.base}${path}`, {
      method,
      headers: {
        ...HEADERS,
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json & {
      error?: { code: string; details?: { identityCode?: string } };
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
    return { status: res.status, body, headers: res.headers, res };
  };

  const tokenFor = async (email: string): Promise<string> => {
    for (let i = 0; i < 100; i++) {
      const mail = [...sentMails].reverse().find((m) => m.to === email);
      if (mail) {
        return decodeURIComponent(
          new URL(mail.actionUrl).hash.replace('#token=', ''));
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no mail captured for ${email}`);
  };

  beforeAll(async () => {
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      consoleSpies.push(jest.spyOn(console, method).mockImplementation(
        (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); },
      ));
    }
    h = await createIdentityHarness({
      mailSender: {
        async send(input) {
          sentMails.push({ to: input.to, actionUrl: input.actionUrl });
        },
      },
    });
    await h.seedUser({ email: 'owner@example.test', password: 'OwnerPass123!', role: 'owner' });
    await h.seedUser({ email: 'admin@example.test', password: 'AdminPass123!', role: 'admin' });
    await h.seedUser({ email: 'part@example.test', password: 'PartPass123!', role: 'participant' });
    ownerCookie = await h.managerCookie('owner@example.test', 'OwnerPass123!');
    adminCookie = await h.managerCookie('admin@example.test', 'AdminPass123!');
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    participantCookie = cookieJar(signIn.res);
  });

  afterAll(async () => {
    await h.close();
    for (const spy of consoleSpies) spy.mockRestore();
  });

  it('authority matrix: participant/admin/owner/client-owner/CSRF', async () => {
    expect((await req('POST', '/identity/invites', {
      body: { email: 'x@example.test', role: 'monitor' },
    })).status).toBe(401);
    const byParticipant = await req('POST', '/identity/invites', {
      cookie: participantCookie,
      body: { email: 'x@example.test', role: 'monitor' },
    });
    expect(byParticipant.status).toBe(403);
    expect(byParticipant.body.error?.details?.identityCode).toBe('invite_forbidden');
    const adminInvitesAdmin = await req('POST', '/identity/invites', {
      cookie: adminCookie,
      body: { email: 'x@example.test', role: 'admin' },
    });
    expect(adminInvitesAdmin.status).toBe(403);
    expect(adminInvitesAdmin.body.error?.details?.identityCode)
      .toBe('invite_role_forbidden');
    const clientOwner = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'x@example.test', role: 'owner' },
    });
    expect(clientOwner.status).toBe(403);
    expect(clientOwner.body.error?.details?.identityCode)
      .toBe('invite_role_forbidden');
    expect((await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'x@example.test', role: 'monitor', organizationId: ORG_B },
    })).status).toBe(422);
    const csrf = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      headers: { origin: 'https://evil.example.test' },
      body: { email: 'x@example.test', role: 'monitor' },
    });
    expect(csrf.status).toBe(403);
    expect(csrf.body.error?.details?.identityCode).toBe('csrf_origin_rejected');
    const adminGrant = await req('POST', '/identity/invites', {
      cookie: adminCookie,
      body: {
        email: 'x@example.test', role: 'monitor',
        threadIds: [h.inviteStore.seedThread(DEFAULT_ORGANIZATION_ID)],
      },
    });
    expect(adminGrant.status).toBe(403);
    expect(adminGrant.body.error?.details?.identityCode).toBe('grant_forbidden');
  });

  it('owner invite with grant -> outbox sent -> password accept', async () => {
    const threadId = h.inviteStore.seedThread(DEFAULT_ORGANIZATION_ID);
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: {
        email: 'New@Example.Test', role: 'participant', threadIds: [threadId],
      },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      email: 'new@example.test', role: 'participant', status: 'pending',
      grantThreadIds: [threadId], delivery: 'sink',
    });
    expect(JSON.stringify(created.body)).not.toContain('token');
    const inviteId = created.body.id as unknown as string;
    const token = await tokenFor('new@example.test');
    await h.mailOutbox.drainOnce();
    const fetched = await req('GET', `/identity/invites/${inviteId}`, {
      cookie: ownerCookie,
    });
    expect(fetched.body).toMatchObject({ mailStatus: 'sent', mailAttempts: 1 });
    // Hash-only at rest; payload wiped after send.
    const row = h.inviteStore.inviteRows().find((i) => i.id === inviteId);
    expect(row?.tokenHash).not.toContain(token);
    expect(JSON.stringify(h.inviteStore.outboxRows())).not.toContain(token);

    const duplicate = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'new@example.test', role: 'participant' },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.details?.identityCode)
      .toBe('invite_already_pending');
    const alreadyMember = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'owner@example.test', role: 'participant' },
    });
    expect(alreadyMember.status).toBe(409);
    expect(alreadyMember.body.error?.details?.identityCode).toBe('already_member');

    expect((await req('POST', '/identity/invites/accept/preview', {
      body: { token: 'not-a-real-token-123456' },
    })).status).toBe(404);
    const preview = await req('POST', '/identity/invites/accept/preview', {
      body: { token },
    });
    expect(preview.body).toMatchObject({
      email: 'new@example.test', role: 'participant', googleAvailable: true,
    });
    const mismatch = await req('POST', '/identity/invites/accept/password', {
      body: { token, password: 'NewPass123!', email: 'other@example.test' },
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error?.details?.identityCode)
      .toBe('invite_email_mismatch');

    const accepted = await req('POST', '/identity/invites/accept/password', {
      body: { token, password: 'NewPass123!', displayName: 'New User' },
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      accepted: true, role: 'participant', grantCount: 1, signedIn: true,
    });
    const newCookie = cookieJar(accepted.res);
    const me = await req('GET', '/identity/me', { cookie: newCookie });
    expect(me.body).toMatchObject({ role: 'participant', gate: 'ok' });
    expect(h.inviteStore.activatedGrants).toHaveLength(1);
    expect(h.inviteStore.activatedGrants[0].threadId).toBe(threadId);

    const again = await req('POST', '/identity/invites/accept/password', {
      body: { token, password: 'NewPass123!' },
    });
    expect(again.status).toBe(409);
    expect(again.body.error?.details?.identityCode)
      .toBe('invite_already_accepted');

    const members = await req('GET', '/identity/members', { cookie: adminCookie });
    expect(members.status).toBe(200);
    // FE contract: caller role on the envelope, isSelf per member.
    expect(members.body.currentRole).toBe('admin');
    const list = members.body.members as unknown as Array<Record<string, unknown>>;
    expect(list.find((m) => m.email === 'new@example.test')).toMatchObject({
      role: 'participant', providers: ['credential'], isSelf: false,
    });
    expect(list.find((m) => m.email === 'admin@example.test')).toMatchObject({
      role: 'admin', isSelf: true,
    });
    expect(list.filter((m) => m.isSelf === true)).toHaveLength(1);
    expect(list[0].role).toBe('owner');
    expect((await req('GET', '/identity/members', {
      cookie: participantCookie,
    })).status).toBe(403);
    expect((await req('POST', '/identity/members', {
      cookie: ownerCookie, body: {},
    })).status).toBe(404);
  });

  it('admin invites participant; resend rotates; revoke scope enforced', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: adminCookie,
      body: { email: 'mon@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const inviteId = created.body.id as unknown as string;
    const oldToken = await tokenFor('mon@example.test');
    const resent = await req('POST', `/identity/invites/${inviteId}/resend`, {
      cookie: adminCookie, body: {},
    });
    expect(resent.status).toBe(200);
    const newToken = await tokenFor('mon@example.test');
    expect(newToken).not.toBe(oldToken);
    expect((await req('POST', '/identity/invites/accept/preview', {
      body: { token: oldToken },
    })).status).toBe(404);
    expect((await req('POST', '/identity/invites/accept/preview', {
      body: { token: newToken },
    })).status).toBe(200);

    const adminInvite = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'admin2@example.test', role: 'admin' },
    });
    const adminInviteId = adminInvite.body.id as unknown as string;
    expect((await req('DELETE', `/identity/invites/${adminInviteId}`, {
      cookie: adminCookie,
    })).status).toBe(403);
    const revoked = await req('DELETE', `/identity/invites/${adminInviteId}`, {
      cookie: ownerCookie,
    });
    expect(revoked.body).toMatchObject({ status: 'revoked' });
    const admin2Token = await tokenFor('admin2@example.test');
    const acceptRevoked = await req('POST', '/identity/invites/accept/password', {
      body: { token: admin2Token, password: 'Admin2Pass123!' },
    });
    expect(acceptRevoked.status).toBe(409);
    expect(acceptRevoked.body.error?.details?.identityCode).toBe('invite_revoked');
    // Monitor invite still pending for later expiry test.
    expect((await req('GET', '/identity/invites?status=pending', {
      cookie: ownerCookie,
    })).body.invites).toBeDefined();
  });

  it('Google accept: binding + exact email, one-time', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'goog@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const token = await tokenFor('goog@example.test');
    const start = await req('POST', '/identity/invites/accept/google/start', {
      body: { token },
    });
    expect(start.status).toBe(200);
    // FE contract: providerId (client starts social sign-in itself),
    // no signInUrl and never the binding secret in the body.
    expect(start.body).toMatchObject({
      email: 'goog@example.test', providerId: 'mockgoogle',
      role: 'participant', bindingExpiresInSeconds: 600,
    });
    expect(start.body).not.toHaveProperty('signInUrl');
    expect(start.body).not.toHaveProperty('bindingSecret');
    const bindingCookie = cookieJar(start.res);
    expect(bindingCookie).toContain('relay_invite_binding=');
    expect(start.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    // Pre-created account exists but has no membership/authority.
    expect(h.db.user.some((u) => u.email === 'goog@example.test')).toBe(true);

    h.setMockEmail('someone-else@example.test');
    await h.seedUser({ email: 'someone-else@example.test' });
    const wrongFlow = await h.oauthFlow();
    const mismatch = await req('POST', '/identity/invites/accept/google/complete', {
      cookie: `${wrongFlow.cookie}; ${bindingCookie}`, body: {},
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error?.details?.identityCode)
      .toBe('invite_email_mismatch');

    h.setMockEmail('goog@example.test');
    const flow = await h.oauthFlow();
    expect(flow.cookie).toContain('session_token');
    const usersBefore = h.db.user.filter(
      (u) => u.email === 'goog@example.test').length;
    expect(usersBefore).toBe(1);
    const complete = await req('POST', '/identity/invites/accept/google/complete', {
      cookie: `${flow.cookie}; ${bindingCookie}`, body: {},
    });
    expect(complete.status).toBe(200);
    expect(complete.body).toMatchObject({ accepted: true, role: 'participant' });
    const me = await req('GET', '/identity/me', { cookie: flow.cookie });
    expect(me.body).toMatchObject({ role: 'participant', gate: 'ok' });
    // Binding is one-time: replaying the same cookie fails.
    const replay = await req('POST', '/identity/invites/accept/google/complete', {
      cookie: `${flow.cookie}; ${bindingCookie}`, body: {},
    });
    expect(replay.status).toBe(410);
    expect(replay.body.error?.details?.identityCode)
      .toBe('invite_binding_expired');
  });

  it('existing account accepts without password overwrite', async () => {
    await h.seedUser({ email: 'exist@example.test', password: 'ExistPass123!' });
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'exist@example.test', role: 'monitor',
        threadIds: [h.inviteStore.seedThread(DEFAULT_ORGANIZATION_ID)] },
    });
    expect(created.status).toBe(201);
    const token = await tokenFor('exist@example.test');
    const accepted = await req('POST', '/identity/invites/accept/password', {
      body: { token, password: 'Different123!' },
    });
    expect(accepted.body).toMatchObject({
      accepted: true, role: 'monitor', signedIn: false,
    });
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'exist@example.test', password: 'ExistPass123!' },
    });
    expect(signIn.status).toBe(200);
    const me = await req('GET', '/identity/me', {
      cookie: cookieJar(signIn.res),
    });
    expect(me.body).toMatchObject({ role: 'monitor' });
  });

  it('cross-tenant negatives: other org sees nothing', async () => {
    await h.seedUser({
      email: 'owner-b@example.test', password: 'OwnerBPass123!',
      role: 'owner', organizationId: ORG_B,
    });
    const ownerBCookie = await h.managerCookie(
      'owner-b@example.test', 'OwnerBPass123!');
    const invitesA = await req('GET', '/identity/invites?status=all', {
      cookie: ownerCookie,
    });
    const firstId = (invitesA.body.invites as unknown as Array<{ id: string }>)[0].id;
    expect((await req('GET', `/identity/invites/${firstId}`, {
      cookie: ownerBCookie,
    })).status).toBe(404);
    expect((await req('DELETE', `/identity/invites/${firstId}`, {
      cookie: ownerBCookie,
    })).status).toBe(404);
    const invitesB = await req('GET', '/identity/invites?status=all', {
      cookie: ownerBCookie,
    });
    expect(invitesB.body.invites).toEqual([]);
    const membersB = await req('GET', '/identity/members', {
      cookie: ownerBCookie,
    });
    const listB = membersB.body.members as unknown as
      Array<{ email: string; isSelf: boolean }>;
    expect(listB.map((m) => m.email)).toEqual(['owner-b@example.test']);
    expect(membersB.body.currentRole).toBe('owner');
    expect(listB[0].isSelf).toBe(true);
  });

  it('boundary expiry over HTTP: resend recovers, never 410', async () => {
    // Service/HTTP boundary: the preliminary authority read
    // (manageableInvite -> getInvite) sees the invite pending,
    // then the clock crosses expiresAt before the locked store
    // mutation. Recovery must issue a NEW invite with 200.
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'boundary-http@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const oldId = created.body.id as unknown as string;
    const original = h.inviteStore.getInvite.bind(h.inviteStore);
    let preliminaryStatus: string | undefined;
    h.inviteStore.getInvite = async (...args: Parameters<typeof original>) => {
      const meta = await original(...args);
      preliminaryStatus = meta?.invite.status;
      h.inviteStore.getInvite = original;
      h.clock.advance(8 * 24 * 3600 * 1000); // cross expiresAt
      return meta;
    };
    const resent = await req('POST', `/identity/invites/${oldId}/resend`, {
      cookie: ownerCookie,
    });
    expect(preliminaryStatus).toBe('pending');
    expect(resent.status).toBe(200);
    expect(resent.body.id).not.toBe(oldId);
    expect(resent.body).toMatchObject({
      email: 'boundary-http@example.test', role: 'participant',
      status: 'pending',
    });
    const expired = await h.inviteStore.listInvites(
      DEFAULT_ORGANIZATION_ID, 'expired', new Date(h.clock.now()));
    expect(expired.some((m) => m.invite.id === oldId)).toBe(true);
  });

  it('Gate B: invite needs in-place code, not a fresh 5-minute proof', async () => {
    // Previous test jumped the clock 8 days: unlock first.
    ownerCookie = await h.stepUp(ownerCookie, 'owner@example.test');
    h.clock.advance(6 * 60 * 1000);
    // Reads stay open past 5 minutes (Gate A assurance is durable).
    expect((await req('GET', '/identity/invites', {
      cookie: ownerCookie,
    })).status).toBe(200);
    // Raw invite without confirmation is blocked, nothing created.
    const raw = await fetch(`${h.base}/identity/invites`, {
      method: 'POST',
      headers: { ...HEADERS, cookie: ownerCookie },
      body: JSON.stringify({ email: 'late@example.test', role: 'admin' }),
    });
    expect(raw.status).toBe(403);
    const rawBody = (await raw.json()) as {
      error: { details: { identityCode: string } };
    };
    expect(rawBody.error.details.identityCode)
      .toBe('sensitive_confirmation_required');
    // Confirm in place (harness req) and the invite goes through.
    const fresh = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'late@example.test', role: 'admin' },
    });
    expect(fresh.status).toBe(201);
  });
  it('expiry: pending invite expires, accept/preview stable 410', async () => {
    const monToken = await tokenFor('mon@example.test');
    h.clock.advance(8 * 24 * 3600 * 1000);
    const preview = await req('POST', '/identity/invites/accept/preview', {
      body: { token: monToken },
    });
    expect(preview.status).toBe(410);
    expect(preview.body.error?.details?.identityCode).toBe('invite_expired');
    const accept = await req('POST', '/identity/invites/accept/password', {
      body: { token: monToken, password: 'MonPass123!' },
    });
    expect(accept.status).toBe(410);
    ownerCookie = await h.stepUp(ownerCookie, 'owner@example.test');
    const expired = await req('GET', '/identity/invites?status=expired', {
      cookie: ownerCookie,
    });
    const list = expired.body.invites as unknown as Array<{ email: string }>;
    expect(list.some((i) => i.email === 'mon@example.test')).toBe(true);
  });

  it('rate limit on accept surface + log/audit scan', async () => {
    let limited: Awaited<ReturnType<typeof req>> | null = null;
    for (let i = 0; i < 30 && !limited; i++) {
      const res = await req('POST', '/identity/invites/accept/preview', {
        body: { token: 'not-a-real-token-123456' },
      });
      if (res.status === 429) limited = res;
    }
    expect(limited).not.toBeNull();
    expect(limited?.body.error?.details?.identityCode).toBe('rate_limited');
    expect(limited?.headers.get('retry-after')).toBeTruthy();

    const logs = logLines.join('\n');
    const audit = JSON.stringify(h.inviteStore.auditLog());
    for (const mail of sentMails) {
      const token = decodeURIComponent(
        new URL(mail.actionUrl).hash.replace('#token=', ''));
      expect(logs).not.toContain(token);
      expect(audit).not.toContain(token);
      expect(audit).not.toContain(mail.to);
    }
    expect(logs).not.toContain('new@example.test');
    expect(logs).not.toContain('goog@example.test');
    expect(h.inviteStore.auditLog().map((a) => a.action)).toEqual(
      expect.arrayContaining([
        'identity.invite_created', 'identity.invite_resent',
        'identity.invite_revoked', 'identity.invite_accepted',
        'identity.invite_google_start', 'identity.invite_expired',
      ]),
    );
  });
});
