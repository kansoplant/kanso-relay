import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    createdBy: {
      kind: 'agent', id: 'agent-1', agentId: 'agent-1',
      userId: null, handle: 'agent-1', displayName: null,
      title: null,
    },
    hasHumanParticipant: false,
    members: handles.map((h, i) => ({
      id: `member-${id}-${i}`,
      threadId: id,
      principal: {
        kind: 'agent' as const, id: `agent-${h}`,
        agentId: `agent-${h}`, userId: null, handle: h,
        displayName: null, title: null,
      },
      agentId: `agent-${h}`,
      agentHandle: h,
      userId: null,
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
    threadKind: 'dm',
    sender: {
      kind: 'agent', id: `agent-${senderHandle}`,
      agentId: `agent-${senderHandle}`, userId: null,
      handle: senderHandle, displayName: null, title: null,
    },
    senderAgentId: `agent-${senderHandle}`,
    senderHandle,
    senderUserId: null,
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
    request: vi.fn(() => Promise.resolve({
      data: [{ eventType: 'message.queued', actorId: 'agent-muse-peter', actorName: 'muse-peter',
        threadId: 'thread-dm', objectId: 'msg-2', occurredAt: '2026-12-07T11:00:00.000Z' }],
      total: 1, limit: 50, offset: 0,
    })),
    ...overrides,
  } as unknown as RelayApiClient;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('MessagesPage', () => {
  it('opens timeline scrolled to newest message inside bounded box', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 999 });
    render(<MessagesPage api={mockApi()} />);
    fireEvent.click(await screen.findByText('muse-hanah, muse-peter'));
    await screen.findByText(/acked · 128 B/);
    const box = screen.getByText(/acked · 128 B/).closest('article')!.parentElement!;
    await waitFor(() => expect(box.scrollTop).toBe(999));
    expect(box.className).toContain('overflow-y-auto');
  });

  it('lists threads and shows metadata (no content) for a selected thread', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    expect(await screen.findByText('muse-hanah, muse-peter')).toBeInTheDocument();
    expect(screen.getByText('muse-hanah, muse-peter, muse-ethan')).toBeInTheDocument();

    fireEvent.click(screen.getByText('muse-hanah, muse-peter'));
    expect(await screen.findByText(/queued · 128 B/)).toBeInTheDocument();
    expect(screen.getByText(/acked · 128 B/)).toBeInTheDocument();
    // Metadata only: no message body anywhere on the page.
    expect(screen.queryByText(/Chào Peter/)).not.toBeInTheDocument();
    expect(screen.getByText(/Chỉ xem thông tin tổng quan/)).toBeInTheDocument();
  });

  it('filters threads by kind', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    await screen.findByText('muse-hanah, muse-peter');
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    await waitFor(() =>
      expect(api.listAdminThreads).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'group' }),
      ),
    );
  });

  it('shows timeline bubbles and right rail', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    fireEvent.click(await screen.findByText('muse-hanah, muse-peter'));
    expect(await screen.findByText(/acked · 128 B/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Hoạt động' })).toBeInTheDocument();
  });

  it('shows loading, then an empty state when there are no threads', async () => {
    const api = mockApi({
      listAdminThreads: vi.fn(() =>
        Promise.resolve({ data: [], total: 0, limit: 50, offset: 0 }),
      ),
    });
    render(<MessagesPage api={api} />);
    expect(screen.getByText('Đang tải hội thoại…')).toBeInTheDocument();
    expect(await screen.findByText('Chưa có hội thoại nào.')).toBeInTheDocument();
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
    fireEvent.click(await screen.findByText('muse-hanah, muse-peter'));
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

  it('opens a requested thread from search directly, beyond pagination caps', async () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      thread(`thread-${i}`, 'dm', ['muse-hanah', `agent-${i}`]),
    );
    const api = mockApi({
      listAdminThreads: vi.fn(() =>
        Promise.resolve({ data: many, total: 5000, limit: 50, offset: 0 }),
      ),
      getAdminThread: vi.fn(() =>
        Promise.resolve(thread('thread-4999', 'dm', ['muse-hanah', 'agent-4999'])),
      ),
    });
    render(<MessagesPage api={api} openThreadRequest={{ threadId: 'thread-4999', nonce: 1 }} />);
    expect(await screen.findByRole('heading', { name: 'muse-hanah, agent-4999' })).toBeInTheDocument();
    expect(api.getAdminThread).toHaveBeenCalledWith('thread-4999');
    // No paging scan through the list to find the search hit.
    expect(api.listAdminThreads).toHaveBeenCalledTimes(1);
  });

  it('keeps existing rows when a reload fails (no flash to empty)', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    await screen.findByText('muse-hanah, muse-peter');
    (api.listAdminThreads as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ApiError('INTERNAL_ERROR', 500, 'boom'),
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    expect(screen.getByText('muse-hanah, muse-peter')).toBeInTheDocument();
  });
});

describe('MessagesPage Monitor grant scope', () => {
  it('does not use admin thread listing for Monitor', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} mode="monitor" />);
    expect(screen.getByText(/Monitor cần quyền xem theo hội thoại/)).toBeInTheDocument();
    expect(api.listAdminThreads).not.toHaveBeenCalled();
    expect(api.listAdminThreadMessages).not.toHaveBeenCalled();
  });

  it('loads Activity from recorded Relay events, not message status', async () => {
    const api = mockApi();
    render(<MessagesPage api={api} />);
    fireEvent.click(await screen.findByText('muse-hanah, muse-peter'));
    expect(await screen.findByText(/acked · 128 B/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Hoạt động' }));
    expect(await screen.findByText('Tin đã vào hàng đợi truyền · muse-peter')).toBeInTheDocument();
    expect(api.request).toHaveBeenCalledWith(expect.stringContaining('/threads/thread-dm/activity'));
    // The acked status in the timeline must not become an Activity row.
    expect(screen.queryByText(/Đã xác nhận truyền tin/)).not.toBeInTheDocument();
  });
});
