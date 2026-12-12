import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueuesPage } from './QueuesPage';
import { ApiError } from '@/lib/api';
import type { RelayApiClient } from '@/lib/api';
import type { QueueDepth, QueueEntryDto } from '@kanso-relay/shared';

const depth: QueueDepth = {
  totalPending: 3,
  totalClaimed: 1,
  totalDeadLetter: 2,
  byAgent: [
    { agentId: 'agent-peter', handle: 'muse-peter', pending: 3, claimed: 1, deadLetter: 2 },
    { agentId: 'agent-ethan', handle: 'muse-ethan', pending: 0, claimed: 0, deadLetter: 0 },
  ],
};

function deadEntry(id: string): QueueEntryDto {
  return {
    id,
    messageId: `msg-${id}`,
    recipientAgentId: 'agent-peter',
    recipientHandle: 'muse-peter',
    status: 'dead_letter',
    batchId: null,
    claimedBy: null,
    claimedAt: null,
    leasedUntil: null,
    attemptCount: 5,
    renewalCount: 0,
    nextRetryAt: null,
    ackedAt: null,
    createdAt: '2026-12-07T11:00:00.000Z',
  };
}

function mockApi(overrides: Partial<RelayApiClient> = {}): RelayApiClient {
  return {
    getQueueDepth: vi.fn(() => Promise.resolve(depth)),
    listDeadLetter: vi.fn(() =>
      Promise.resolve({
        data: [deadEntry('entry-1'), deadEntry('entry-2')],
        total: 2,
        limit: 50,
        offset: 0,
      }),
    ),
    requeueExpired: vi.fn(() => Promise.resolve({ requeued: 2, deadLettered: 0 })),
    ...overrides,
  } as unknown as RelayApiClient;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('QueuesPage', () => {
  it('shows system totals, per-agent depth and dead-letter metadata', async () => {
    render(<QueuesPage api={mockApi()} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getAllByText('Pending').length).toBeGreaterThan(0));
    // Totals cards: Pending 3, Claimed 1, Dead-letter 2 (first match each
    // is the totals card; the same labels repeat in the per-agent table).
    expect(screen.getAllByText('Pending')[0].closest('div')).toHaveTextContent('3');
    expect(screen.getAllByText('Claimed')[0].closest('div')).toHaveTextContent('1');
    expect(screen.getAllByText('Dead-letter')[0].closest('div')).toHaveTextContent('2');
    expect(screen.getAllByText('muse-peter').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Dead-letter' })).toBeInTheDocument();
    // Dead-letter rows show recipient + attempts, never message content.
    expect(screen.getAllByText('5').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Chào Peter/)).not.toBeInTheDocument();
  });

  it('keeps the dead-letter table inside a horizontal scroller', async () => {
    // Regression: with rows present, the bare 4-column table's min
    // width (~360 px) overflowed the Queues page at a 360 px viewport
    // (M5 responsive re-run, 2026-12-08). The table must scroll inside
    // its container, like the Security audit-log table.
    render(<QueuesPage api={mockApi()} pollIntervalMs={0} />);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Dead-letter' })).toBeInTheDocument());
    const deadTable = screen
      .getAllByRole('table')
      .find((t) => t.textContent?.includes('Recipient'));
    expect(deadTable).toBeDefined();
    expect(deadTable!.parentElement).toHaveClass('overflow-x-auto');
  });

  it('shows an empty dead-letter state', async () => {
    const api = mockApi({
      listDeadLetter: vi.fn(() =>
        Promise.resolve({ data: [], total: 0, limit: 50, offset: 0 }),
      ),
    });
    render(<QueuesPage api={api} pollIntervalMs={0} />);
    expect(await screen.findByText('No dead-letter entries.')).toBeInTheDocument();
  });

  it('shows an error state when the depth load fails', async () => {
    const api = mockApi({
      getQueueDepth: vi.fn(() =>
        Promise.reject(new ApiError('FORBIDDEN', 403, 'not an admin')),
      ),
    });
    render(<QueuesPage api={api} pollIntervalMs={0} />);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(alerts[0]).toHaveTextContent('not an admin');
  });

  it('asks for confirmation before requeueing, then reports the result', async () => {
    const api = mockApi();
    render(<QueuesPage api={api} pollIntervalMs={0} />);
    await screen.findByRole('heading', { name: 'Queues' });
    await waitFor(() => expect(screen.getAllByText('Pending').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Requeue expired' }));
    expect(screen.getByText('Requeue expired entries now?')).toBeInTheDocument();
    expect(api.requeueExpired).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm requeue' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Requeued 2 expired entries.'),
    );
    expect(api.requeueExpired).toHaveBeenCalledTimes(1);
  });

  it('cancelling the confirmation does not call requeue', async () => {
    const api = mockApi();
    render(<QueuesPage api={api} pollIntervalMs={0} />);
    await screen.findByRole('heading', { name: 'Queues' });
    await waitFor(() => expect(screen.getAllByText('Pending').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Requeue expired' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.requeueExpired).not.toHaveBeenCalled();
    expect(screen.queryByText('Requeue expired entries now?')).not.toBeInTheDocument();
  });

  it('reports a requeue failure', async () => {
    const api = mockApi({
      requeueExpired: vi.fn(() =>
        Promise.reject(new ApiError('INTERNAL_ERROR', 500, 'boom')),
      ),
    });
    render(<QueuesPage api={api} pollIntervalMs={0} />);
    await screen.findByRole('heading', { name: 'Queues' });
    await waitFor(() => expect(screen.getAllByText('Pending').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole('button', { name: 'Requeue expired' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm requeue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Requeue failed — boom');
  });

  it('polls again after the interval (no WebSocket)', async () => {
    // Real timers with a short interval: the page re-fetches on schedule.
    const api = mockApi();
    render(<QueuesPage api={api} pollIntervalMs={50} />);
    await waitFor(() => expect(api.getQueueDepth).toHaveBeenCalledTimes(1));
    await waitFor(
      () =>
        expect(vi.mocked(api.getQueueDepth).mock.calls.length).toBeGreaterThanOrEqual(3),
      { timeout: 2000 },
    );
    expect(vi.mocked(api.listDeadLetter).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('does not re-fetch on every successful load (no request storm)', async () => {
    // Regression test (M5 responsive check, 2026-12-08): `load` used to
    // depend on `depth`/`deadLetter.length`, so every successful load
    // recreated it, re-ran the polling effect and immediately fetched
    // again — dozens of requests in seconds, burning the admin's whole
    // 60 req/min budget and 429-ing the page. With fake timers the
    // schedule is exact: mount + one tick per interval, nothing more.
    vi.useFakeTimers();
    const api = mockApi();
    render(<QueuesPage api={api} pollIntervalMs={1000} />);
    // Advancing fake timers fires the polling interval; the async
    // load it triggers resolves and setStates, so the advance must
    // run inside act() or React warns the update was not wrapped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0);
    expect(api.getQueueDepth).toHaveBeenCalledTimes(1);
    expect(api.listDeadLetter).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(api.getQueueDepth).toHaveBeenCalledTimes(3);
    expect(api.listDeadLetter).toHaveBeenCalledTimes(3);
  });
});
