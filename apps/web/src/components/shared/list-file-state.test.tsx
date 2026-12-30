/**
 * UI fix 2026-12-30 sections 1-2: stale-kind list gating,
 * search/kind empty states, and File tab loading/error/empty
 * states with per-filter counts. Simulated fixtures only.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadDto, ViewerConversationDto, ViewerMode } from '@kanso-relay/shared';
import type {
  ConversationDataAdapter, WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import type { ThreadKindFilter } from '@/lib/conversation-adapter';
import { ConversationWorkspace } from './conversation-workspace';
import { ConversationRailContent, type RailDocument } from './conversation-rail';

const member = (agentId: string, name: string) => ({
  id: `m-${agentId}`, threadId: 't1',
  principal: {
    kind: 'agent' as const, id: agentId, agentId, userId: null,
    handle: name.toLowerCase(), displayName: name, title: null,
  },
  agentId, agentHandle: name.toLowerCase(), userId: null,
  agentDisplayName: name, agentTitle: null,
  joinedAt: '2026-12-20T00:00:00Z',
});
const sender = (agentId: string, name: string) => ({
  kind: 'agent' as const, id: agentId, agentId, userId: null,
  handle: name, displayName: null, title: null,
});
const dm: ThreadDto = {
  id: 't1', kind: 'dm', createdByAgentId: 'a1',
  createdBy: sender('a1', 'hanah'), hasHumanParticipant: false,
  members: [member('a1', 'Hanah'), member('a2', 'Peter')],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
};
const group: ThreadDto = {
  ...dm, id: 't2', kind: 'group',
  members: [...dm.members, member('a3', 'Ethan')],
  updatedAt: '2026-12-21T01:00:00Z',
};
const msg = (id: string, threadId: string, parts: ViewerConversationDto['messages']['data'][number]['parts']) => ({
  id, threadId, threadKind: threadId === 't2' ? 'group' as const : 'dm' as const,
  sender: sender('a1', 'hanah'), senderAgentId: 'a1',
  senderHandle: 'hanah', senderUserId: null, status: 'acked' as const,
  contentSizeBytes: 5, contentFormat: 'canonical_v1' as const,
  contentSchemaVersion: 1, correlationId: null, replyToMessageId: null,
  createdAt: '2026-12-21T01:00:00Z', ackedAt: null,
  expiresAt: '2026-12-28T00:00:00Z', parts,
});
const dmConversation: ViewerConversationDto = {
  thread: dm, mode: 'monitor',
  messages: {
    data: [msg('m1', 't1', [
      { type: 'text', text: 'Việc mới nhất https://example.com/ke-hoach' },
      {
        type: 'file', assetId: 'asset-1', filename: 'bao-cao.md',
        mimeType: 'text/markdown', sizeBytes: 128, sha256: 'a'.repeat(64),
      },
    ])],
    total: 1, limit: 50, offset: 0,
  },
};
const groupConversation: ViewerConversationDto = {
  thread: group, mode: 'monitor',
  messages: {
    data: [msg('m2', 't2', [{
      type: 'image', assetId: 'asset-2', filename: 'moss.png',
      mimeType: 'image/png', sizeBytes: 10, sha256: 'b'.repeat(64),
    }])],
    total: 1, limit: 50, offset: 0,
  },
};
const caps: WorkspaceCapabilities = {
  transport: 'human-cookie', canMessages: true, canMonitor: true,
  monitorScope: 'agent-agent-default', activity: true,
  searchMetadata: false, searchNavigation: false, directory: false,
  presence: false, unread: false, notifications: false,
  observerManagement: false, canSendMessage: false,
  canCreateConversation: false, readOnly: true,
};
type Page = { data: ThreadDto[]; total: number; limit: number; offset: number };
const page = (data: ThreadDto[], total = data.length): Page =>
  ({ data, total, limit: 50, offset: 0 });
function deferred<T>() {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function adapter(
  listThreads: (mode: ViewerMode, q: { kind: ThreadKindFilter }) => Promise<Page>,
): ConversationDataAdapter {
  return {
    capabilities: vi.fn(async () => caps),
    listThreads: vi.fn(listThreads),
    getConversation: vi.fn(async (_mode, id) =>
      (id === 't2' ? groupConversation : dmConversation)),
    downloadAsset: vi.fn(async () => new Blob(['x'])),
    listActivity: vi.fn(async () => ({ data: [], total: 0, limit: 50, offset: 0 })),
  };
}
const renderWs = (a: ConversationDataAdapter, mode: ViewerMode = 'monitor') =>
  render(<ConversationWorkspace adapter={a} mode={mode}
    identityKey="id-1" selfName="Owner" selfRole="Owner" />);
const listText = (c: HTMLElement) =>
  c.querySelector('[data-list-scroll]')?.textContent ?? '';

describe('stale-kind list gating (section 1)', () => {
  it.each(['monitor', 'messages'] as const)(
    '%s: kind switch hides old rows/total, keeps timeline', async (mode) => {
      const gate = deferred<Page>();
      const a = adapter(async (_m, q) =>
        (q.kind === 'group' ? gate.promise : page([dm, group], 2)));
      const { container } = renderWs(a, mode);
      expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
      expect(screen.getByLabelText('2 hội thoại')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
      // Pending: no previous-kind rows, placeholder total, busy.
      await waitFor(() => expect(listText(container)).not.toContain('Peter'));
      expect(screen.getByLabelText('Đang tải hội thoại'))
        .toHaveTextContent('…');
      expect(container.querySelector('[data-list-scroll]'))
        .toHaveAttribute('aria-busy', 'true');
      expect(screen.getByText(/Việc mới nhất/)).toBeInTheDocument();
      await act(async () => { gate.resolve(page([group], 1)); });
      await waitFor(() => expect(listText(container)).toContain('Ethan'));
      expect(screen.getByLabelText('1 hội thoại')).toBeInTheDocument();
    });

  it('rapid kind switch resolving in reverse keeps the latest kind', async () => {
    const groupGate = deferred<Page>(); const dmGate = deferred<Page>();
    const a = adapter(async (_m, q) => (q.kind === 'group'
      ? groupGate.promise : q.kind === 'dm' ? dmGate.promise
        : page([dm, group], 2)));
    const { container } = renderWs(a);
    expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Trực tiếp' }));
    await act(async () => { dmGate.resolve(page([dm], 1)); });
    await waitFor(() => expect(listText(container)).toContain('Peter'));
    await act(async () => { groupGate.resolve(page([group], 1)); });
    expect(listText(container)).not.toContain('Ethan');
    expect(screen.getByLabelText('1 hội thoại')).toBeInTheDocument();
  });

  it('kind fetch error shows no previous-kind rows or total', async () => {
    const a = adapter(async (_m, q) => {
      if (q.kind === 'group') throw new Error('Mạng chập chờn');
      return page([dm, group], 2);
    });
    const { container } = renderWs(a);
    expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Mạng chập chờn');
    expect(listText(container)).not.toContain('Peter');
    expect(screen.getByLabelText('Hội thoại không khả dụng'))
      .toHaveTextContent('…');
    expect(container.querySelector('[data-list-scroll]'))
      .toHaveAttribute('aria-busy', 'false');
    expect(screen.queryByText('Đang tải hội thoại…'))
      .not.toBeInTheDocument();
    expect(screen.queryByLabelText('Đang tải hội thoại'))
      .not.toBeInTheDocument();
  });

  it('initial fetch error clears busy and loading status', async () => {
    const a = adapter(async () => { throw new Error('Mạng chập chờn'); });
    const { container } = renderWs(a);
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Mạng chập chờn');
    expect(listText(container)).not.toContain('Peter');
    expect(screen.getByLabelText('Hội thoại không khả dụng'))
      .toHaveTextContent('…');
    expect(container.querySelector('[data-list-scroll]'))
      .toHaveAttribute('aria-busy', 'false');
    expect(screen.queryByText('Đang tải hội thoại…'))
      .not.toBeInTheDocument();
    expect(screen.queryByLabelText('Đang tải hội thoại'))
      .not.toBeInTheDocument();
  });
});

describe('search and kind empty states (section 1)', () => {
  it('search-empty even at total 0; show-all clears query and empty kind', async () => {
    const a = adapter(async (_m, q) =>
      (q.kind === 'all' ? page([dm], 1) : page([], 0)));
    const { container } = renderWs(a, 'messages');
    expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
    const search = screen.getByPlaceholderText('Tìm hội thoại, agent...');
    // Whitespace-only query is not a query.
    fireEvent.change(search, { target: { value: '   ' } });
    expect(listText(container)).toContain('Peter');
    expect(screen.queryByText('Không tìm thấy hội thoại phù hợp.'))
      .not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'khongco' } });
    expect(await screen.findByText('Không tìm thấy hội thoại phù hợp.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tất cả hội thoại' }));
    await waitFor(() => expect(listText(container)).toContain('Peter'));
    // Empty kind tab without query, then with query at total 0.
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    expect(await screen.findByText('Chưa có hội thoại nhóm nào.'))
      .toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'khongco' } });
    expect(await screen.findByText('Không tìm thấy hội thoại phù hợp.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tất cả hội thoại' }));
    await waitFor(() => expect(listText(container)).toContain('Peter'));
    expect(screen.getByRole('tab', { name: 'Tất cả' }))
      .toHaveAttribute('aria-selected', 'true');
  });

  it('empty direct tab names the kind and returns to Tất cả', async () => {
    const a = adapter(async (_m, q) =>
      (q.kind === 'dm' ? page([], 0) : page([dm], 1)));
    renderWs(a, 'messages');
    expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Cá nhân' }));
    expect(await screen.findByText('Chưa có hội thoại cá nhân nào.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tất cả hội thoại' }));
    expect(await screen.findByLabelText('1 hội thoại')).toBeInTheDocument();
  });
});

describe('File tab states (section 2)', () => {
  const link: RailDocument = {
    key: 'l1', kind: 'link', sender: 'Hanah',
    createdAt: '2026-12-21T01:00:00Z', url: 'https://example.com/ke-hoach',
  };
  const rail = (extra: Record<string, unknown> = {}) => render(
    <ConversationRailContent tab="documents" thread={dm}
      permission="Tham gia" documents={[link]} {...extra} />);

  it('loading hides count/filter/empty; error never claims empty', () => {
    const { rerender } = rail({ documents: [], documentsState: 'loading' });
    expect(screen.getByRole('status')).toHaveTextContent('Đang tải file…');
    expect(screen.queryByText(/0 mục/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hình' }))
      .not.toBeInTheDocument();
    expect(screen.queryByText('Chưa có file')).not.toBeInTheDocument();
    rerender(<ConversationRailContent tab="documents" thread={dm}
      permission="Tham gia" documents={[]} documentsState="error" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Không tải được file…');
    expect(screen.queryByText('Chưa có file')).not.toBeInTheDocument();
  });

  it('admin metadata null keeps no-authority surface by default', () => {
    rail({ documents: null });
    expect(screen.getByText('File cần quyền xem nội dung')).toBeInTheDocument();
  });

  it('per-filter empty title, unit count and show-all', () => {
    rail();
    expect(screen.getByText('1 mục')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Liên kết' }));
    expect(screen.getByText('1 liên kết')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hình' }));
    expect(screen.getByText('Chưa có hình')).toBeInTheDocument();
    expect(screen.getAllByText(/tối đa 50 tin đã tải gần nhất/).length)
      .toBeGreaterThan(0);
    expect(screen.getByText('0 hình')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tất cả' }));
    expect(screen.getByText('1 mục')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /example\.com/ }))
      .toBeInTheDocument();
    for (const [tab, title] of [['Video', 'Chưa có video'],
      ['File', 'Chưa có file']] as const) {
      fireEvent.click(screen.getByRole('button', { name: tab }));
      expect(screen.getByText(title)).toBeInTheDocument();
    }
  });

  it('filter resets on thread change, survives same-thread rerender', async () => {
    const a = adapter(async () => page([dm, group], 2));
    const ui = (mode: ViewerMode) => (
      <ConversationWorkspace adapter={a} mode={mode}
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    const { container, rerender } = render(ui('monitor'));
    expect(await screen.findByText(/Việc mới nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'File' }));
    expect(await screen.findByText('2 mục')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Liên kết' }));
    expect(screen.getByText('1 liên kết')).toBeInTheDocument();
    rerender(ui('monitor'));
    expect(screen.getByText('1 liên kết')).toBeInTheDocument();
    // Switch to the group thread: filter resets to Tất cả.
    const rows = container.querySelectorAll('[data-list-scroll] button');
    expect(rows[1].textContent).toContain('Ethan');
    fireEvent.click(rows[1]);
    expect((await screen.findAllByText('moss.png')).length).toBeGreaterThan(0);
    expect(screen.getByText('1 mục')).toBeInTheDocument();
  });
});
