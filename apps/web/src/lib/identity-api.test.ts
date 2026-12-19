import { describe, expect, it, vi } from 'vitest';
import { RelayApiClient } from './api';
import {
  createIdentityApi, inviteTokenFromLocation, inviteUrlWithoutToken,
  isGoogleCompletePath, isInvitePath, stripInviteTokenFromHistory,
} from './identity-api';

function clientWith(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(handler(url, init) ?? {}), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  const client = new RelayApiClient({ baseUrl: '', fetchImpl: fetchImpl as unknown as typeof fetch });
  client.setToken('MOCK-TOKEN');
  return { api: createIdentityApi(client), calls };
}

const bodyOf = (call: { init?: RequestInit }) => JSON.parse(String(call.init?.body));

describe('identity api client (M9 Slice 2 contract)', () => {
  it('normalises backend members envelope: currentRole + isSelf + memberSince', async () => {
    const { api, calls } = clientWith(() => ({
      currentRole: 'admin',
      members: [
        {
          userId: 'u1', displayName: 'Owner One', email: 'owner@example.com',
          role: 'owner', status: 'active', providers: ['credential'],
          totpVerified: true, memberSince: '2026-12-01T00:00:00Z', isSelf: false,
        },
        {
          userId: 'u2', displayName: 'Admin Two', email: 'admin@example.com',
          role: 'admin', status: 'active', providers: ['google'],
          totpVerified: true, memberSince: '2026-12-02T00:00:00Z', isSelf: true,
        },
      ],
    }));
    const result = await api.listMembers();
    expect(calls[0].url).toBe('/identity/members');
    expect(result.currentRole).toBe('admin');
    expect(result.members[0]).toMatchObject({
      id: 'u1', name: 'Owner One', isSelf: false, joinedAt: '2026-12-01T00:00:00Z',
    });
    expect(result.members[1]).toMatchObject({ id: 'u2', isSelf: true });
  });

  it('derives invite status from expiry; revoke is DELETE /identity/invites/:id', async () => {
    const { api, calls } = clientWith((url) => {
      if (url === '/identity/invites?status=all' && calls.length === 1) {
        return { invites: [
          { id: 'i1', email: 'a@example.com', role: 'participant', status: 'pending', expiresAt: '2999-01-01T00:00:00Z' },
          { id: 'i2', email: 'b@example.com', role: 'monitor', expiresAt: '2020-01-01T00:00:00Z' },
        ] };
      }
      return { id: 'i3', email: 'c@example.com', role: 'admin', status: 'pending' };
    });
    const invites = await api.listInvites();
    expect(invites.map((i) => i.status)).toEqual(['pending', 'expired']);
    await api.createInvite({ email: 'c@example.com', role: 'admin' });
    await api.resendInvite('i1');
    await api.revokeInvite('i1');
    expect(calls.map((c) => `${c.init?.method ?? 'GET'} ${c.url}`)).toEqual([
      'GET /identity/invites?status=all',
      'POST /identity/invites',
      'POST /identity/invites/i1/resend',
      'DELETE /identity/invites/i1',
    ]);
    expect(bodyOf(calls[1])).toEqual({ email: 'c@example.com', role: 'admin' });
  });

  it('preview/password are POSTs with token in the body, never the URL', async () => {
    const { api, calls } = clientWith((url) => {
      if (url.endsWith('/accept/preview')) {
        return {
          email: 'new@example.com', role: 'participant',
          organizationId: 'org-1', status: 'pending',
          expiresAt: '2999-01-01T00:00:00Z', googleAvailable: false,
        };
      }
      return {
        accepted: true, organizationId: 'org-1', role: 'participant',
        grantCount: 2, signedIn: true,
      };
    });
    const preview = await api.previewInvite('tok en');
    expect(preview).toMatchObject({
      email: 'new@example.com', emailMasked: 'n***@example.com',
      organizationId: 'org-1', googleAvailable: false,
    });
    expect(calls[0].url).toBe('/identity/invites/accept/preview');
    expect(calls[0].init?.method).toBe('POST');
    expect(bodyOf(calls[0])).toEqual({ token: 'tok en' });
    expect(calls[0].init?.credentials).toBe('include');

    const accepted = await api.acceptInvite('tok', 'secret-pass', {
      displayName: '  New User ', email: 'new@example.com',
    });
    expect(calls[1].url).toBe('/identity/invites/accept/password');
    expect(bodyOf(calls[1])).toEqual({
      token: 'tok', password: 'secret-pass',
      displayName: 'New User', email: 'new@example.com',
    });
    expect(calls[1].init?.credentials).toBe('include');
    expect(accepted).toMatchObject({
      accepted: true, role: 'participant', grantCount: 2, signedIn: true,
    });

    await api.acceptInvite('tok', 'secret-pass');
    expect(bodyOf(calls[2])).toEqual({ token: 'tok', password: 'secret-pass' });
  });

  it('google: start (binding cookie) then social sign-in to google-complete', async () => {
    const { api, calls } = clientWith((url) => {
      if (url.endsWith('/accept/google/start')) {
        // Backend dto: providerId, no signInUrl.
        return {
          providerId: 'google', email: 'new@example.com',
          role: 'participant', bindingExpiresInSeconds: 600,
        };
      }
      if (url === '/api/auth/sign-in/social') {
        return { url: 'https://accounts.google.com/o/oauth2/auth?x=1', redirect: true };
      }
      return { accepted: true, organizationId: 'org-1', role: 'participant', grantCount: 0 };
    });
    const navigate = vi.fn();
    await api.startGoogleAccept('tok', navigate);
    expect(calls.map((c) => `${c.init?.method} ${c.url}`)).toEqual([
      'POST /identity/invites/accept/google/start',
      'POST /api/auth/sign-in/social',
    ]);
    expect(bodyOf(calls[0])).toEqual({ token: 'tok' });
    expect(calls[0].init?.credentials).toBe('include');
    expect(bodyOf(calls[1])).toEqual({
      provider: 'google',
      callbackURL: `${window.location.origin}/accept-invite/google-complete`,
    });
    expect(calls[1].init?.credentials).toBe('include');
    expect(navigate).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/auth?x=1');

    const done = await api.completeGoogleAccept();
    expect(calls[2].url).toBe('/identity/invites/accept/google/complete');
    expect(calls[2].init?.method).toBe('POST');
    expect(calls[2].init?.body).toBeUndefined();
    expect(calls[2].init?.credentials).toBe('include');
    expect(done).toMatchObject({ accepted: true, role: 'participant', signedIn: null });
  });

  it('google start uses the providerId from the dto (mock provider)', async () => {
    const { api, calls } = clientWith((url) =>
      url.endsWith('/google/start')
        ? { providerId: 'mockgoogle', email: 'a@example.com', role: 'monitor', bindingExpiresInSeconds: 600 }
        : { url: 'https://idp.example.test/auth' },
    );
    await api.startGoogleAccept('tok', vi.fn());
    expect(bodyOf(calls[1]).provider).toBe('mockgoogle');
  });

  it.each([401, 403])(
    'is cookie-only: identity %s sends no Bearer and never fires onUnauthorized',
    async (status) => {
      const onUnauthorized = vi.fn();
      const calls: { url: string; init?: RequestInit }[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response(
          JSON.stringify({ error: { code: 'FORBIDDEN', message: 'no identity session' } }),
          { status, headers: { 'Content-Type': 'application/json' } },
        );
      });
      const client = new RelayApiClient({
        baseUrl: '', onUnauthorized, fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      client.setToken('kv_viewer');
      const api = createIdentityApi(client);
      await expect(api.listThreadViewers?.('t1')).rejects.toMatchObject({ status });
      await expect(api.listMembers()).rejects.toMatchObject({ status });
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(calls.map((c) => c.url)).toEqual([
        '/identity/threads/t1/viewers', '/identity/members',
      ]);
      for (const call of calls) {
        expect(call.init?.credentials).toBe('include');
        expect(new Headers(call.init?.headers).get('Authorization')).toBeNull();
      }
    },
  );

  it('parses the mail hash shape plus existing URL shapes only', () => {
    // Canonical mail actionUrl: /invite#token=...
    expect(inviteTokenFromLocation('/invite', '', '#token=abc123')).toBe('abc123');
    expect(inviteTokenFromLocation('/accept-invite', '', '#token=a%20b')).toBe('a b');
    expect(inviteTokenFromLocation('/invite', '', '#other=1&token=xyz')).toBe('xyz');
    expect(inviteTokenFromLocation('/accept-invite/abc', '', '')).toBe('abc');
    expect(inviteTokenFromLocation('/invites/accept/a%20b', '', '')).toBe('a b');
    expect(inviteTokenFromLocation('/accept-invite', '?token=xyz', '')).toBe('xyz');
    expect(inviteTokenFromLocation('/', '?token=xyz', '#token=xyz')).toBeNull();
    expect(inviteTokenFromLocation('/messages', '', '#token=xyz')).toBeNull();
    // google-complete is a route, never a token.
    expect(inviteTokenFromLocation('/accept-invite/google-complete', '', '')).toBeNull();
    expect(isGoogleCompletePath('/accept-invite/google-complete')).toBe(true);
    expect(isInvitePath('/accept-invite/google-complete')).toBe(false);
    expect(isInvitePath('/invite')).toBe(true);
  });

  it('strips the token from the URL/history, keeping other params', () => {
    expect(inviteUrlWithoutToken('/invite', '', '#token=secret')).toBe('/invite');
    expect(inviteUrlWithoutToken('/accept-invite/secret', '', '')).toBe('/accept-invite');
    expect(inviteUrlWithoutToken('/accept-invite', '?token=secret&x=1', '#token=secret&y=2'))
      .toBe('/accept-invite?x=1#y=2');

    window.history.replaceState(null, '', '/invite#token=secret');
    stripInviteTokenFromHistory();
    expect(window.location.pathname).toBe('/invite');
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('secret');
    window.history.replaceState(null, '', '/');
  });
});
