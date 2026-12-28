/** Adapter contract: single credential, capability matrix. */
import { describe, expect, it, vi } from 'vitest';
import type { HumanRoutingCapabilityDto } from '@kanso-relay/shared';
import {
  humanCookieAdapter, viewerTokenAdapter,
} from './conversation-adapter';
import { HumanSessionApi } from './human-session-api';
import type { RelayApiClient } from './api';
import { ViewerRelayApiClient } from './viewer-api';

const routing: HumanRoutingCapabilityDto = {
  userId: 'u1', email: 'owner@example.test', displayName: 'Owner',
  organizationId: 'org-1', role: 'owner', gate: 'ok',
  landing: 'monitor', canMessages: true, canSendMessage: false,
  canMonitor: true,
  monitorScope: 'agent-agent-default',
};

describe('conversation adapters', () => {
  it('token: search/unread on, observer/directory off, no viewers op', async () => {
    const adapter = viewerTokenAdapter({} as ViewerRelayApiClient);
    const caps = await adapter.capabilities();
    expect(caps).toMatchObject({
      transport: 'viewer-token', searchMetadata: true,
      searchNavigation: true, directory: false, presence: false,
      unread: true, notifications: true, observerManagement: false,
    });
    expect(adapter.searchMetadata).toBeTypeOf('function');
    expect('listThreadViewers' in adapter).toBe(false);
  });

  it('human: search/unread/notifications/directory off, no search op', async () => {
    const adapter = humanCookieAdapter(new HumanSessionApi(), routing);
    const caps = await adapter.capabilities();
    expect(caps).toMatchObject({
      transport: 'human-cookie', searchMetadata: false,
      searchNavigation: false, directory: false, presence: false,
      unread: false, notifications: false, observerManagement: true,
      monitorScope: 'agent-agent-default',
    });
    expect(adapter.searchMetadata).toBeUndefined();
    expect('listThreadViewers' in adapter).toBe(false);
    // Server withholds send capability: no composer send path.
    expect(caps.canSendMessage).toBe(false);
    expect(caps.readOnly).toBe(true);
    expect(adapter.sendMessage).toBeUndefined();
    expect(adapter.uploadAttachment).toBeUndefined();
  });

  it('human with server send capability exposes send/upload only', async () => {
    const adapter = humanCookieAdapter(new HumanSessionApi(), {
      ...routing, canSendMessage: true,
    });
    const caps = await adapter.capabilities();
    expect(caps.canSendMessage).toBe(true);
    expect(caps.readOnly).toBe(false);
    expect(adapter.sendMessage).toBeTypeOf('function');
    expect(adapter.uploadAttachment).toBeTypeOf('function');
    // Send capability never grants Monitor/search/unread.
    expect(caps.searchMetadata).toBe(false);
    expect(caps.unread).toBe(false);
  });

  it('new conversation is Owner-only (v0.1) in the capability matrix', async () => {
    const viewer = await viewerTokenAdapter(
      {} as ViewerRelayApiClient).capabilities();
    expect(viewer.canCreateConversation).toBe(false);
    for (const [role, expected] of [
      ['owner', true], ['admin', false],
      ['participant', false], ['monitor', false], [null, false],
    ] as const) {
      const caps = await humanCookieAdapter(
        new HumanSessionApi(),
        { ...routing, role, canSendMessage: true },
      ).capabilities();
      expect(caps.canCreateConversation).toBe(expected);
    }
    // Owner without the server send capability: no dead entry.
    const noSend = await humanCookieAdapter(
      new HumanSessionApi(), routing).capabilities();
    expect(noSend.canCreateConversation).toBe(false);
  });

  it('send capability without Messenger access stays read-only', async () => {
    const adapter = humanCookieAdapter(new HumanSessionApi(), {
      ...routing, canMessages: false, canSendMessage: true,
    });
    const caps = await adapter.capabilities();
    expect(caps.canSendMessage).toBe(false);
    expect(adapter.sendMessage).toBeUndefined();
  });

  it('viewer download 401: onUnauthorized only for current credential/context', async () => {
    const onUnauthorized = vi.fn();
    let resolveFetch!: (r: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((res) => {
      resolveFetch = res;
    }));
    const api = new ViewerRelayApiClient({
      baseUrl: 'https://relay.example.test', onUnauthorized,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const adapter = viewerTokenAdapter(api);
    const unauthorized = () => new Response(
      JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'x' } }),
      { status: 401, headers: { 'Content-Type': 'application/json' } });

    // Replacement login re-tokens the shared client while the old
    // download is pending: its late 401 must not drop the new session.
    api.setToken('old-token');
    const stale = adapter.downloadAsset('a1');
    const staleExpect = expect(stale).rejects.toMatchObject({ status: 401 });
    api.setToken('new-token');
    resolveFetch(unauthorized());
    await staleExpect;
    expect(onUnauthorized).not.toHaveBeenCalled();

    // Same credential but caller context no longer current (unmount).
    const unmounted = adapter.downloadAsset('a1', { isCurrent: () => false });
    const unmountedExpect = expect(unmounted)
      .rejects.toMatchObject({ status: 401 });
    resolveFetch(unauthorized());
    await unmountedExpect;
    expect(onUnauthorized).not.toHaveBeenCalled();

    // Current credential + current context: identity loss still fires.
    const current = adapter.downloadAsset('a1', { isCurrent: () => true });
    const currentExpect = expect(current).rejects.toMatchObject({ status: 401 });
    resolveFetch(unauthorized());
    await currentExpect;
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('human api sends kind + activity with cookie only', async () => {
    const request = vi.fn(async () => ({}));
    const api = new HumanSessionApi(
      { request } as unknown as RelayApiClient);
    await api.listHumanThreads('monitor', { kind: 'group', limit: 50, offset: 0 });
    await api.listHumanActivity('monitor', 't1', { limit: 50, offset: 0 });
    expect(request).toHaveBeenNthCalledWith(1,
      '/human/monitor?limit=50&offset=0&kind=group',
      { credentials: 'include' });
    expect(request).toHaveBeenNthCalledWith(2,
      '/human/monitor/t1/activity?limit=50&offset=0',
      { credentials: 'include' });
  });
});

describe('decision-card adapter wiring (simulated)', () => {
  it('human: resolve/cancel are cookie-only on the contract paths', async () => {
    const request = vi.fn(async () => ({}));
    const api = new HumanSessionApi(
      { request } as unknown as RelayApiClient);
    const adapter = humanCookieAdapter(api, routing);
    await adapter.resolveDecision?.('t1', 'dec-1', 'a', 'key-1');
    await adapter.cancelDecision?.('t1', 'dec-1');
    expect(request).toHaveBeenNthCalledWith(1,
      '/human/threads/t1/decisions/dec-1/resolve',
      {
        method: 'POST', credentials: 'include',
        body: JSON.stringify({
          option_id: 'a', idempotency_key: 'key-1',
        }),
      });
    expect(request).toHaveBeenNthCalledWith(2,
      '/human/threads/t1/decisions/dec-1/cancel',
      {
        method: 'POST', credentials: 'include',
        body: JSON.stringify({}),
      });
    // Monitor write exception never becomes a composer path.
    expect(adapter.sendMessage).toBeUndefined();
  });

  it('viewer token: resolve goes through its Bearer client only', async () => {
    const request = vi.fn(async () => ({}));
    const adapter = viewerTokenAdapter(
      { request } as unknown as ViewerRelayApiClient);
    await adapter.resolveDecision?.('t1', 'dec-1', 'b', 'key-2');
    expect(request).toHaveBeenCalledWith(
      '/threads/t1/decisions/dec-1/resolve',
      {
        method: 'POST',
        body: JSON.stringify({
          option_id: 'b', idempotency_key: 'key-2',
        }),
      });
    expect(adapter.sendMessage).toBeUndefined();
  });
});
