import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SecurityPage } from './SecurityPage';
import { MockRelayApiClient } from '@/test/mock-api-client';
import { ViewerRelayApiClient } from '@/lib/viewer-api';

describe('SecurityPage integration (shared mock client)', () => {
  it('flows across tabs — tokens → allowlist → audit — through one client', async () => {
    const client = new MockRelayApiClient();
    render(<SecurityPage client={client} />);

    // Tokens tab (default): agents + tokens load.
    expect(await screen.findByText('kr_9f2c')).toBeInTheDocument();

    // Allowlist tab: rows load from the same client.
    fireEvent.click(screen.getByRole('tab', { name: 'Allowlist' }));
    expect(await screen.findByText('Default-open (ADR-0009)')).toBeInTheDocument();
    expect(
      within(await screen.findByRole('table')).getByText('muse-peter'),
    ).toBeInTheDocument();

    // Audit tab: records load from the same client.
    fireEvent.click(screen.getByRole('tab', { name: 'Audit log' }));
    const auditTable = await screen.findByRole('table');
    expect(within(auditTable).getByText('token.issue')).toBeInTheDocument();
    expect(within(auditTable).getByText('allowlist.add')).toBeInTheDocument();

    // Back to Tokens: state is reloaded, not stale.
    fireEvent.click(screen.getByRole('tab', { name: 'Tokens' }));
    expect(await screen.findByText('kr_9f2c')).toBeInTheDocument();

    expect(client.calls).toContain('listAgents');
    expect(
      client.calls.some((c) => c.startsWith('listAgentTokens:')),
    ).toBe(true);
    expect(client.calls.some((c) => c.startsWith('listAllowlist:'))).toBe(true);
    expect(
      client.calls.some((c) => c.startsWith('listAuditLogs:')),
    ).toBe(true);
  });

  it('runs a token lifecycle across the security section (issue → rotate → revoke)', async () => {
    const client = new MockRelayApiClient();
    render(<SecurityPage client={client} />);
    await screen.findByText('kr_9f2c');

    fireEvent.click(screen.getByRole('button', { name: 'Issue token' }));
    expect(await screen.findByText(/Save this token now/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /I saved it — hide token/ }),
    );
    await waitFor(() =>
      expect(screen.queryByText('MOCK-ONE-TIME-TOKEN')).not.toBeInTheDocument(),
    );

    // Rotate the first token, then revoke the new one — each step
    // confirmed, each step visible in the shared call log.
    const rotateButtons = screen.getAllByRole('button', { name: 'Rotate' });
    fireEvent.click(rotateButtons[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate token' }));
    expect(await screen.findByText(/Save this token now/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: /I saved it — hide token/ }),
    );

    const revokeButtons = screen.getAllByRole('button', { name: 'Revoke' });
    fireEvent.click(revokeButtons[1]);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke token' }));
    await waitFor(() =>
      expect(screen.getAllByText('revoked').length).toBeGreaterThanOrEqual(1),
    );
    expect(client.calls.filter((c) => c.startsWith('revokeToken:')).length).toBe(1);
    expect(client.calls.filter((c) => c.startsWith('rotateToken:')).length).toBe(1);
  });

  it('login-by-token → security flow: the fetch client sends the hand-typed admin token', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      // Referenced only to keep the fetch signature (call[1] is init).
      void _init;
      const body =
        url.includes('/admin/agents/') && url.includes('/tokens')
          ? { data: [], total: 0, limit: 50, offset: 0 }
          : {
              data: [
                {
                  id: '3f8a2c1e-0000-4000-8000-000000000001',
                  handle: 'muse-hanah',
                  displayName: 'Hanah — Chief Agent',
                  status: 'active',
                  createdAt: '2026-12-07T14:00:00.000Z',
                  updatedAt: '2026-12-07T14:00:00.000Z',
                },
              ],
              total: 1,
              limit: 100,
              offset: 0,
            };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const client = new ViewerRelayApiClient({
      baseUrl: '',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    client.setToken('MOCK-ADMIN-TOKEN');
    render(<SecurityPage client={client} />);
    await screen.findByText(/No tokens for/);
    // B's client sends headers as a Headers instance (not a plain
    // record), so read Authorization accordingly.
    const authHeaders = fetchMock.mock.calls.map((call) => {
      const headers = (call[1] as RequestInit | undefined)?.headers;
      return headers instanceof Headers
        ? headers.get('Authorization')
        : (headers as Record<string, string> | undefined)?.Authorization;
    });
    expect(authHeaders.length).toBeGreaterThan(0);
    for (const header of authHeaders) {
      expect(header).toBe('Bearer MOCK-ADMIN-TOKEN');
    }
  });
});

describe('SecurityPage responsive layout (class/render level)', () => {
  it('uses a collapsible row nav on narrow screens and a sidebar from lg', async () => {
    const client = new MockRelayApiClient();
    const { container } = render(<SecurityPage client={client} />);
    // The default Tokens tab loads agents/tokens asynchronously;
    // wait for that to settle inside the test, otherwise its
    // setState lands after the test ends (act(...) warning).
    expect(await screen.findByText('kr_9f2c')).toBeInTheDocument();
    const nav = container.querySelector('nav[aria-label="Security sections"]');
    expect(nav).not.toBeNull();
    // Narrow: horizontal scroll row; wide (lg): fixed vertical sidebar.
    expect(nav?.className).toContain('overflow-x-auto');
    expect(nav?.className).toContain('lg:flex-col');
    expect(nav?.className).toContain('lg:w-56');
    const layout = container.querySelector('div.flex.min-h-screen');
    expect(layout?.className).toContain('flex-col');
    expect(layout?.className).toContain('lg:flex-row');
  });

  it('renders at a narrow viewport (360 px) with scrollable tables', async () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 360,
    });
    window.dispatchEvent(new Event('resize'));
    const client = new MockRelayApiClient();
    const { container } = render(<SecurityPage client={client} />);
    expect(await screen.findByText('kr_9f2c')).toBeInTheDocument();
    // Tables stay usable on narrow screens via horizontal scroll wrappers.
    const scroller = container.querySelector('.overflow-x-auto.rounded-lg');
    expect(scroller).not.toBeNull();
    // Tab nav stays reachable by horizontal scroll, not clipped away.
    const nav = container.querySelector('nav[aria-label="Security sections"]');
    expect(nav?.className).toContain('overflow-x-auto');
  });
});
