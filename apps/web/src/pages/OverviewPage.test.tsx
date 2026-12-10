import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/lib/auth';
import { ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { OverviewPage } from '@/pages/OverviewPage';
import { adminMe, installFetchMock } from '@/test/fetch-mock';

const HEALTH = {
  status: 'ok',
  version: '0.2.0',
  uptimeSeconds: 3661,
  database: 'ok',
  timestamp: '2026-12-08T09:00:00.000Z',
};

const QUEUES = {
  totalPending: 2,
  totalClaimed: 1,
  totalDeadLetter: 1,
  byAgent: [
    { agentId: 'a1', handle: 'muse-peter', pending: 2, claimed: 1, deadLetter: 1 },
  ],
};

const AUDIT = {
  data: [
    {
      id: 'e1',
      actor: 'muse-hanah',
      actorAgentId: 'a0',
      action: 'queue.dead_letter',
      targetType: 'queue_entry',
      targetId: 'q1',
      metadata: null,
      createdAt: '2026-12-08T08:55:00.000Z',
    },
    {
      id: 'e2',
      actor: 'muse-hanah',
      actorAgentId: 'a0',
      action: 'agent.create',
      targetType: 'agent',
      targetId: 'a2',
      metadata: null,
      createdAt: '2026-12-08T08:50:00.000Z',
    },
  ],
  total: 2,
  limit: 10,
  offset: 0,
};

function installOverviewMocks(overrides: { health?: unknown; queues?: unknown; audit?: unknown } = {}) {
  return installFetchMock((url) => {
    if (url.endsWith('/me')) return { status: 200, body: adminMe() };
    if (url.endsWith('/health')) return { status: 200, body: overrides.health ?? HEALTH };
    if (url.includes('/admin/agents')) {
      const suspended = url.includes('status=suspended');
      return { status: 200, body: { data: [], total: suspended ? 1 : 3, limit: 1, offset: 0 } };
    }
    if (url.endsWith('/admin/queues')) return { status: 200, body: overrides.queues ?? QUEUES };
    if (url.includes('/admin/audit-logs')) return { status: 200, body: overrides.audit ?? AUDIT };
    return null;
  });
}

function renderOverview() {
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
  return render(
    <AuthProvider>
      <OverviewPage />
    </AuthProvider>,
  );
}

describe('OverviewPage', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows health, agent counts, queue depth and recent errors', async () => {
    installOverviewMocks();
    renderOverview();

    // Health card.
    expect(await screen.findByText('System health')).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('1h 1m')).toBeInTheDocument();

    // Counts: 3 active agents, 1 suspended, 2 pending, 1 claimed, 1 dead-letter.
    const stats = screen.getAllByText('3');
    expect(stats.length).toBeGreaterThan(0);
    expect(screen.getByText('Active agents')).toBeInTheDocument();
    expect(screen.getByText('1 suspended')).toBeInTheDocument();
    expect(screen.getByText('Pending in queue')).toBeInTheDocument();

    // Queue depth by agent.
    expect(screen.getByText('muse-peter')).toBeInTheDocument();

    // Recent errors: only the dead-letter event, not agent.create.
    expect(screen.getByText('queue.dead_letter')).toBeInTheDocument();
    expect(screen.queryByText('agent.create')).not.toBeInTheDocument();
  });

  it('shows an empty state when there are no queued messages or recent errors', async () => {
    installOverviewMocks({
      queues: { totalPending: 0, totalClaimed: 0, totalDeadLetter: 0, byAgent: [] },
      audit: { data: [], total: 0, limit: 10, offset: 0 },
    });
    renderOverview();

    expect(await screen.findByText('All inboxes are empty.')).toBeInTheDocument();
    expect(screen.getByText('Nothing dead-lettered or requeued lately.')).toBeInTheDocument();
  });

  it('shows a degraded badge when the database is down', async () => {
    installOverviewMocks({
      health: { ...HEALTH, status: 'degraded', database: 'error' },
    });
    renderOverview();

    expect(await screen.findByText('Degraded')).toBeInTheDocument();
  });

  it('shows an error state with retry when the API fails', async () => {
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe() };
      return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'boom' } } };
    });
    renderOverview();

    expect(await screen.findByText('Could not load this page')).toBeInTheDocument();
    expect(screen.getByText('boom')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(within(document.body).queryByText('System health')).not.toBeInTheDocument();
  });
});
