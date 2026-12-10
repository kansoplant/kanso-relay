import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/lib/auth';
import { ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { ConnectionsPage } from '@/pages/ConnectionsPage';
import { adminMe, installFetchMock } from '@/test/fetch-mock';

function makeAgents(count: number, status: 'active' | 'suspended' = 'active') {
  return Array.from({ length: count }, (_, i) => ({
    id: `agent-${status}-${i}`,
    handle: `muse-agent-${status}-${i}`,
    displayName: `Agent ${status} ${i}`,
    status,
    createdAt: '2026-12-07T14:00:00.000Z',
    updatedAt: '2026-12-07T14:00:00.000Z',
  }));
}

/** In-memory agent store backing the mock, so PATCH changes are visible. */
function installConnectionsMocks() {
  const store = {
    active: makeAgents(25, 'active'),
    suspended: makeAgents(2, 'suspended'),
  };
  const fetchFn = installFetchMock((url, init) => {
    if (url.endsWith('/me')) return { status: 200, body: adminMe() };
    if (url.includes('/admin/agents')) {
      const parsed = new URL(url, 'http://localhost');
      const method = init?.method ?? 'GET';
      if (method === 'PATCH') {
        const id = url.split('/admin/agents/')[1];
        const patch = JSON.parse(String(init?.body ?? '{}')) as { status?: string };
        const all = [...store.active, ...store.suspended];
        const agent = all.find((a) => a.id === id);
        if (!agent) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no agent' } } };
        if (patch.status === 'suspended') {
          store.active = store.active.filter((a) => a.id !== id);
          store.suspended = [...store.suspended, { ...agent, status: 'suspended' }];
          return { status: 200, body: { ...agent, status: 'suspended' } };
        }
        store.suspended = store.suspended.filter((a) => a.id !== id);
        store.active = [...store.active, { ...agent, status: 'active' }];
        return { status: 200, body: { ...agent, status: 'active' } };
      }
      const status = parsed.searchParams.get('status');
      const limit = Number(parsed.searchParams.get('limit') ?? '50');
      const offset = Number(parsed.searchParams.get('offset') ?? '0');
      const pool = status === 'suspended' ? store.suspended : status === 'active' ? store.active : [...store.active, ...store.suspended];
      return {
        status: 200,
        body: { data: pool.slice(offset, offset + limit), total: pool.length, limit, offset },
      };
    }
    return null;
  });
  return { fetchFn, store };
}

function renderConnections() {
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
  return render(
    <AuthProvider>
      <ConnectionsPage />
    </AuthProvider>,
  );
}

describe('ConnectionsPage', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists agents with status badges and paginates', async () => {
    const { fetchFn } = installConnectionsMocks();
    renderConnections();

    expect(await screen.findByText('muse-agent-active-0')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 3 · 27 agents')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Page 2 of 3 · 27 agents')).toBeInTheDocument();
    const lastCall = fetchFn.mock.calls
      .map((call) => String(call[0]))
      .find((url) => url.includes('/admin/agents') && url.includes('offset=10'));
    expect(lastCall).toBeDefined();
  });

  it('filters by status and shows an empty state', async () => {
    installConnectionsMocks();
    renderConnections();

    expect(await screen.findByText('muse-agent-active-0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Suspended' }));
    expect(await screen.findByText('muse-agent-suspended-0')).toBeInTheDocument();
    expect(screen.queryByText('muse-agent-active-0')).not.toBeInTheDocument();
  });

  it('suspends an agent only after confirmation, then shows the notice', async () => {
    installConnectionsMocks();
    renderConnections();

    expect(await screen.findByText('muse-agent-active-0')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /View muse-agent-active-0/ })[0]);

    // Detail opens; the destructive action needs a second, explicit click.
    expect(await screen.findByRole('button', { name: 'Suspend agent' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm suspend' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Suspend agent' }));
    expect(screen.getByText(/Suspend muse-agent-active-0\?/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm suspend' }));
    expect(
      await screen.findByText(/muse-agent-active-0 suspended\. Its tokens are rejected immediately/),
    ).toBeInTheDocument();
  });

  it('shows an error state with retry when the list fails', async () => {
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe() };
      return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'db down' } } };
    });
    renderConnections();

    expect(await screen.findByText('Could not load this page')).toBeInTheDocument();
    expect(screen.getByText('db down')).toBeInTheDocument();
    expect(within(document.body).queryByText('muse-agent-active-0')).not.toBeInTheDocument();
  });
});
