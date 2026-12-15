import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MessagesPage } from './MessagesPage';
import { ApiError } from '@/lib/api';
import type { RelayApiClient } from '@/lib/api';
import type { MessageDto, ThreadDto } from '@kanso-relay/shared';

function thread(id: string, kind: 'dm' | 'group', handles: string[]): ThreadDto {
  return {
    id,
    kind,
    createdByAgentId: 'agent-1',
    members: handles.map((h, i) => ({
      id: `member-${id}-${i}`,
      threadId: id,
      agentId: `agent-${h}`,
      agentHandle: h,
      joinedAt: '2026-12-07T10:00:00.000Z',
    })),
    createdAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:00:00.000Z',
  };
}

function message(id: string, senderHandle: string, status: MessageDto['status']): MessageDto {
  return {
    id,
    threadId: 'thread-dm',
    senderAgentId: `agent-${senderHandle}`,
    senderHandle,
    status,
    contentSizeBytes: 128,
    contentFormat: 'legacy_text',
    contentSchemaVersion: null,
    correlationId: null,
    replyToMessageId: null,
    createdAt: '2026-12-07T11:00:00.000Z',
    ackedAt: null,
    expiresAt: '2026-12-14T11:00:00.000Z',
  };
}

function mockApi(overrides: Partial<RelayApiClient> = {}): RelayApiClient {
  return {
    listAdminThreads: vi.fn(() =>
      Promise.resolve({
        data: [
          thread('thread-dm', 'dm', ['muse-hanah', 'muse-peter']),
          thread('thread-group', 'group', ['muse-hanah', 'muse-peter', 'muse-ethan']),
        ],
        total: 2,
        limit: 50,
        offset: 0,
      }),
    ),
    listAdminThreadMessages: vi.fn(() =>
      Promise.resolve({
        data: [
          message('msg-1', 'muse-hanah', 'queued'),
          message('msg-2', 'muse-peter', 'acked'),
        ],
        total: 2,
        limit: 50,
        offset: 0,
      }),
    ),
    ...overrides,
  } as unknown as RelayApiClient;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('MessagesPage', () => {
  it('lists threads and shows metadata (no content) for a selected thread', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    expect(await screen.findByText(/DM — muse-hanah, muse-peter/)).toBeInTheDocument();
    expect(screen.getByText(/Group — muse-hanah, muse-peter, muse-ethan/)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/DM — muse-hanah, muse-peter/));
    const table = await screen.findByRole('table');
    expect(within(table).getByText('muse-hanah')).toBeInTheDocument();
    expect(within(table).getByText('queued')).toBeInTheDocument();
    expect(within(table).getByText('acked')).toBeInTheDocument();
    expect(within(table).getAllByText('128 B')).toHaveLength(2);
    // Metadata only: no message body anywhere on the page.
    expect(screen.queryByText(/Chào Peter/)).not.toBeInTheDocument();
    expect(screen.getByText(/Metadata only/)).toBeInTheDocument();
  });

  it('filters threads by kind', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    await screen.findByText(/DM — muse-hanah, muse-peter/);
    fireEvent.change(screen.getByLabelText('Filter threads by type'), {
      target: { value: 'group' },
    });
    await waitFor(() =>
      expect(api.listAdminThreads).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'group' }),
      ),
    );
  });

  it('filters messages by status', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    fireEvent.click(await screen.findByText(/DM — muse-hanah, muse-peter/));
    await screen.findByRole('table');
    fireEvent.change(screen.getByLabelText('Filter messages by status'), {
      target: { value: 'acked' },
    });
    await waitFor(() =>
      expect(api.listAdminThreadMessages).toHaveBeenLastCalledWith(
        'thread-dm',
        expect.objectContaining({ status: 'acked' }),
      ),
    );
  });

  it('shows loading, then an empty state when there are no threads', async () => {
    const api = mockApi({
      listAdminThreads: vi.fn(() =>
        Promise.resolve({ data: [], total: 0, limit: 50, offset: 0 }),
      ),
    });
    render(<MessagesPage api={api} />);
    expect(screen.getByText('Loading threads…')).toBeInTheDocument();
    expect(await screen.findByText('No threads yet.')).toBeInTheDocument();
  });

  it('shows an error state when thread loading fails', async () => {
    const api = mockApi({
      listAdminThreads: vi.fn(() =>
        Promise.reject(new ApiError('FORBIDDEN', 403, 'not an admin')),
      ),
    });
    render(<MessagesPage api={api} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('not an admin');
  });

  it('shows an empty state for a thread with no messages', async () => {
    const api = mockApi({
      listAdminThreadMessages: vi.fn(() =>
        Promise.resolve({ data: [], total: 0, limit: 50, offset: 0 }),
      ),
    });
    render(<MessagesPage api={api} />);
    fireEvent.click(await screen.findByText(/DM — muse-hanah, muse-peter/));
    expect(await screen.findByText('No messages in this thread.')).toBeInTheDocument();
  });

  it('pages the thread list with the Next button', async () => {
    const many = Array.from({ length: 51 }, (_, i) =>
      thread(`thread-${i}`, 'dm', ['muse-hanah', `agent-${i}`]),
    );
    const api = mockApi({
      listAdminThreads: vi.fn((query?: { offset?: number }) =>
        Promise.resolve({
          data: many.slice(query?.offset ?? 0, (query?.offset ?? 0) + 50),
          total: 51,
          limit: 50,
          offset: query?.offset ?? 0,
        }),
      ),
    });
    render(<MessagesPage api={api} />);
    await screen.findByText('Showing 1–50 of 51');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() =>
      expect(api.listAdminThreads).toHaveBeenLastCalledWith(
        expect.objectContaining({ offset: 50 }),
      ),
    );
    expect(await screen.findByText('Showing 51–51 of 51')).toBeInTheDocument();
  });
});
