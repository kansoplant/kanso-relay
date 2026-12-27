/**
 * New conversation (human-chat v0.1, Owner-only) simulated
 * tests: Owner gate, picker search/select/deselect over the
 * complete paginated agent list (>100, de-duplicated),
 * incomplete-load lock + retry, suspended exclusion, create
 * navigation/list reload/composer focus, create-error
 * selection retention, mobile touch/overflow classes.
 * Fixtures are simulated data, labelled as such.
 */
import {
  fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadDto } from '@kanso-relay/shared';
import { ApiError } from '@/lib/api';
import type {
  ConversationDataAdapter, OwnerNewConversationManager,
  WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import type { SettingsAgent } from '@/lib/settings-agents-api';
import { ConversationWorkspace } from './conversation-workspace';

const agent = (
  id: string, handle: string, displayName: string | null,
  title: string | null = null,
  status: SettingsAgent['status'] = 'active',
): SettingsAgent => ({
  id, handle, displayName, title, status, activeTokenCount: 1,
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
});
const HANAH = agent('a1', 'muse-hanah', 'Hanah', 'Chief Agent');
const PETER = agent(
  'a2', 'muse-peter', 'Peter', 'Content Marketing Specialist');
const SUSPENDED = agent(
  'a3', 'muse-suspended', 'Ngưng Hoạt Động', 'Đã tạm ngưng',
  'suspended');

const member = (
  kind: 'agent' | 'human', id: string, name: string,
  handle: string | null, title: string | null = null,
) => ({
  id: `m-${id}`, threadId: 't', joinedAt: '2026-12-20T00:00:00Z',
  principal: {
    kind, id, agentId: kind === 'agent' ? id : null,
    userId: kind === 'human' ? id : null,
    handle, displayName: name, title,
  },
  agentId: kind === 'agent' ? id : null,
  agentHandle: handle, userId: kind === 'human' ? id : null,
  agentDisplayName: kind === 'agent' ? name : null,
  agentTitle: title,
});
const thread = (
  id: string, kind: 'dm' | 'group', agents: SettingsAgent[],
): ThreadDto => ({
  id, kind, createdByAgentId: null,
  createdBy: {
    kind: 'human', id: 'u1', agentId: null, userId: 'u1',
    handle: null, displayName: 'Owner', title: null,
  },
  hasHumanParticipant: true,
  members: [
    member('human', 'u1', 'Owner', null),
    ...agents.map((a) => member(
      'agent', a.id, a.displayName ?? a.handle, a.handle, a.title)),
  ],
  createdAt: '2026-12-27T00:00:00Z',
  updatedAt: '2026-12-27T01:00:00Z',
});
const EXISTING = thread('t1', 'dm', [HANAH]);

function caps(
  overrides: Partial<WorkspaceCapabilities> = {},
): WorkspaceCapabilities {
  return {
    transport: 'human-cookie', canMessages: true,
    canMonitor: true, monitorScope: 'agent-agent-default',
    activity: true, searchMetadata: false,
    searchNavigation: false, directory: false, presence: false,
    unread: false, notifications: false,
    observerManagement: true, canSendMessage: true,
    canCreateConversation: true, readOnly: false, ...overrides,
  };
}

function pagedManager(
  agents: SettingsAgent[],
  createThread = vi.fn(async (input: {
    kind: 'dm' | 'group'; memberAgentHandles?: string[];
  }) => thread('t-new', input.kind, agents.filter(
    (a) => input.memberAgentHandles?.includes(a.handle)))),
): OwnerNewConversationManager & {
  listAgents: ReturnType<typeof vi.fn>;
  createThread: typeof createThread;
} {
  return {
    listAgents: vi.fn(async (page?: {
      limit?: number; offset?: number;
    }) => ({
      data: agents.slice(
        page?.offset ?? 0,
        (page?.offset ?? 0) + (page?.limit ?? 50)),
      total: agents.length, limit: page?.limit ?? 50,
      offset: page?.offset ?? 0,
    })),
    createThread,
  };
}

function renderWorkspace(opts: {
  manager?: OwnerNewConversationManager | null;
  mode?: 'messages' | 'monitor';
  capOverrides?: Partial<WorkspaceCapabilities>;
  createdThread?: ThreadDto;
} = {}) {
  let threads = [EXISTING];
  const onSelectThread = vi.fn();
  const adapter: ConversationDataAdapter = {
    capabilities: vi.fn(async () => caps(opts.capOverrides)),
    listThreads: vi.fn(async (_mode, q) => ({
      data: threads, total: threads.length,
      limit: q.limit, offset: q.offset,
    })),
    getConversation: vi.fn(async (_mode, threadId) => ({
      thread: threads.find((t) => t.id === threadId)
        ?? opts.createdThread ?? EXISTING,
      mode: 'messages' as const,
      messages: { data: [], total: 0, limit: 50, offset: 0 },
    })),
    downloadAsset: vi.fn(async () => new Blob(['x'])),
    listActivity: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
    sendMessage: vi.fn(async () => ({} as never)),
    uploadAttachment: vi.fn(async () => ({} as never)),
  };
  const view = render(
    <ConversationWorkspace adapter={adapter}
      mode={opts.mode ?? 'messages'} identityKey="human:u1"
      ownUserId="u1" selfName="Owner" selfRole="Chủ sở hữu"
      newConversationManager={opts.manager ?? null}
      onSelectThread={onSelectThread} />);
  return {
    ...view, adapter, onSelectThread,
    setThreads: (next: ThreadDto[]) => { threads = next; },
  };
}

async function openPicker() {
  fireEvent.click(await screen.findByRole(
    'button', { name: 'Cuộc trò chuyện mới' }));
  return screen.findByRole(
    'dialog', { name: 'Cuộc trò chuyện mới' });
}
const searchBox = () => screen.getByLabelText(
  'Tìm agent theo tên, handle hoặc chức danh');
const createButton = () => screen.getByRole(
  'button', { name: 'Tạo cuộc trò chuyện' });

describe('new conversation Owner gate', () => {
  it('no manager, no capability, or Monitor mode: no button', async () => {
    const manager = pagedManager([HANAH]);
    const first = renderWorkspace({ manager: null });
    expect(await screen.findByLabelText('Nhập tin nhắn'))
      .toBeInTheDocument();
    expect(screen.queryByRole(
      'button', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument();
    first.unmount();

    const second = renderWorkspace({
      manager, capOverrides: { canCreateConversation: false },
    });
    expect(await screen.findByLabelText('Nhập tin nhắn'))
      .toBeInTheDocument();
    expect(screen.queryByRole(
      'button', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument();
    second.unmount();

    renderWorkspace({ manager, mode: 'monitor' });
    expect(await screen.findByRole(
      'heading', { name: 'Monitor' })).toBeInTheDocument();
    await waitFor(() => expect(
      screen.getAllByText(/Chỉ xem/).length).toBeGreaterThan(0));
    expect(screen.queryByRole(
      'button', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument();
  });
});

describe('new conversation picker', () => {
  it('search, select/deselect, group create navigates + reloads + focuses composer', async () => {
    const created = thread('t-new', 'group', [HANAH, PETER]);
    const manager = pagedManager(
      [HANAH, PETER, SUSPENDED],
      vi.fn(async () => created));
    const ws = renderWorkspace({ manager, createdThread: created });
    const button = await screen.findByRole(
      'button', { name: 'Cuộc trò chuyện mới' });
    // Mobile: full-width 44px entry, no 360-390px overflow.
    expect(button.className).toContain('min-h-11');
    expect(button.className).toContain('w-full');
    expect(button.className).toContain('min-w-0');

    const dialog = await openPicker();
    // Shared dialog: bottom sheet on mobile, modal on sm+.
    expect(dialog.className).toContain('w-full');
    expect(dialog.className).toContain('max-w-[512px]');
    expect(dialog.parentElement?.className).toContain('items-end');
    expect(dialog.parentElement?.className)
      .toContain('sm:items-center');
    expect(await screen.findByRole(
      'checkbox', { name: 'Chọn Hanah' })).toBeInTheDocument();
    // Name main line, job title small below, handle meta.
    expect(dialog.textContent).toContain('Hanah');
    expect(dialog.textContent).toContain('Chief Agent');
    expect(dialog.textContent).toContain('@muse-hanah');
    // Suspended agent never appears in the picker results.
    expect(screen.queryByRole(
      'checkbox', { name: 'Chọn Ngưng Hoạt Động' }))
      .not.toBeInTheDocument();
    fireEvent.change(searchBox(),
      { target: { value: 'muse-suspended' } });
    expect(await screen.findByText('Không tìm thấy agent phù hợp.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole(
      'button', { name: 'Hiện tất cả agent' }));

    // Search by handle (@ prefix ok), select, deselect via chip.
    fireEvent.change(searchBox(),
      { target: { value: '@muse-peter' } });
    const peterBox = await screen.findByRole(
      'checkbox', { name: 'Chọn Peter' });
    expect(peterBox.closest('label')?.className)
      .toContain('min-h-11');
    fireEvent.click(peterBox);
    expect(screen.getByText(/1 agent · Cuộc trò chuyện trực tiếp/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole(
      'button', { name: 'Bỏ chọn Peter' }));
    expect(screen.getByText('Chưa chọn agent nào'))
      .toBeInTheDocument();
    expect(createButton()).toBeDisabled();

    // Two agents = group.
    fireEvent.change(searchBox(), { target: { value: '' } });
    fireEvent.click(await screen.findByRole(
      'checkbox', { name: 'Chọn Hanah' }));
    fireEvent.click(screen.getByRole(
      'checkbox', { name: 'Chọn Peter' }));
    expect(screen.getByText(/2 agent · Nhóm/)).toBeInTheDocument();
    expect(createButton().className).toContain('min-h-11');
    ws.setThreads([created, EXISTING]);
    const listCallsBefore =
      (ws.adapter.listThreads as ReturnType<typeof vi.fn>)
        .mock.calls.length;
    fireEvent.click(createButton());

    await waitFor(() => expect(screen.queryByRole(
      'dialog', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument());
    expect(manager.createThread).toHaveBeenCalledWith({
      kind: 'group',
      memberAgentHandles: ['muse-hanah', 'muse-peter'],
    });
    // Navigates to the new thread and reloads the list (all).
    expect(ws.onSelectThread).toHaveBeenCalledWith(
      't-new', expect.objectContaining({ mode: 'messages' }));
    await waitFor(() => expect(
      (ws.adapter.listThreads as ReturnType<typeof vi.fn>)
        .mock.calls.length).toBeGreaterThan(listCallsBefore));
    expect(ws.adapter.listThreads).toHaveBeenLastCalledWith(
      'messages', expect.objectContaining({ kind: 'all' }));
    // Focus lands in the composer of the new thread.
    await waitFor(() => expect(document.activeElement)
      .toBe(screen.getByLabelText('Nhập tin nhắn')));
  });

  it('one agent creates a DM', async () => {
    const manager = pagedManager([HANAH, PETER]);
    renderWorkspace({ manager });
    await openPicker();
    fireEvent.click(await screen.findByRole(
      'checkbox', { name: 'Chọn Peter' }));
    fireEvent.click(createButton());
    await waitFor(() => expect(manager.createThread)
      .toHaveBeenCalledWith({
        kind: 'dm', memberAgentHandles: ['muse-peter'],
      }));
  });

  it('agent beyond position 100 is findable by name/handle/title, de-duplicated', async () => {
    const fillers = Array.from({ length: 100 }, (_, i) => agent(
      `f${i + 1}`, `muse-filler-${i + 1}`,
      `Agent ${String(i + 1).padStart(3, '0')}`));
    const target = agent(
      'target', 'muse-target-101', 'Đích Đến', 'Chuyên gia đích');
    const agents = [
      ...fillers, target, fillers[0],
      agent('f101', 'muse-filler-101', 'Agent 101'),
    ];
    const manager = pagedManager(agents);
    renderWorkspace({ manager });
    await openPicker();
    expect(await screen.findByRole(
      'checkbox', { name: 'Chọn Agent 001' })).toBeInTheDocument();
    expect(manager.listAgents).toHaveBeenCalledWith(
      { limit: 100, offset: 0 });
    expect(manager.listAgents).toHaveBeenCalledWith(
      { limit: 100, offset: 100 });
    // Duplicate id across pages renders exactly once.
    expect(screen.getAllByRole(
      'checkbox', { name: 'Chọn Agent 001' })).toHaveLength(1);

    for (const query of [
      'Đích', 'muse-target-101', 'Chuyên gia đích',
    ]) {
      fireEvent.change(searchBox(), { target: { value: query } });
      expect(await screen.findAllByRole(
        'checkbox', { name: 'Chọn Đích Đến' })).toHaveLength(1);
    }
    fireEvent.click(screen.getByRole(
      'checkbox', { name: 'Chọn Đích Đến' }));
    fireEvent.click(createButton());
    await waitFor(() => expect(manager.createThread)
      .toHaveBeenCalledWith({
        kind: 'dm', memberAgentHandles: ['muse-target-101'],
      }));
  });

  it('selection stops at the server bound of 50 agents', async () => {
    const many = Array.from({ length: 55 }, (_, i) => agent(
      `c${i + 1}`, `muse-cap-${i + 1}`, `Cap ${i + 1}`));
    renderWorkspace({ manager: pagedManager(many) });
    await openPicker();
    const boxes = await screen.findAllByRole('checkbox');
    expect(boxes).toHaveLength(55);
    boxes.forEach((box) => fireEvent.click(box));
    expect(screen.getByText(/50 agent · Nhóm/)).toBeInTheDocument();
    expect(screen.getByText(/Đã chọn tối đa 50 agent/))
      .toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')
      .filter((box) => (box as HTMLInputElement).checked))
      .toHaveLength(50);
  });

  it.each([
    ['middle page error', 'error'],
    ['empty page before total', 'empty'],
    ['total changes mid-load', 'total'],
  ] as const)(
    'incomplete load (%s) locks creation and retry recovers',
    async (_label, brokenKind) => {
      const many = Array.from({ length: 150 }, (_, i) => agent(
        `m${i + 1}`, `muse-many-${i + 1}`, `Many ${i + 1}`));
      let broken = true;
      const manager: OwnerNewConversationManager = {
        listAgents: vi.fn(async (page) => {
          const offset = page?.offset ?? 0;
          if (broken && offset > 0) {
            if (brokenKind === 'error') {
              throw new Error('network down');
            }
            if (brokenKind === 'empty') {
              return {
                data: [], total: many.length,
                limit: 100, offset,
              };
            }
            return {
              data: many.slice(offset, offset + 100),
              total: many.length + 1, limit: 100, offset,
            };
          }
          return {
            data: many.slice(offset, offset + 100),
            total: many.length, limit: 100, offset,
          };
        }),
        createThread: vi.fn(async () => thread('t-new', 'dm', [many[0]])),
      };
      renderWorkspace({ manager });
      await openPicker();
      expect(await screen.findByRole('alert'))
        .toHaveTextContent(/Danh sách agent tải chưa đủ/);
      expect(createButton()).toBeDisabled();
      expect(screen.queryByRole(
        'checkbox', { name: 'Chọn Many 1' }))
        .not.toBeInTheDocument();

      broken = false;
      fireEvent.click(screen.getByRole(
        'button', { name: 'Thử tải lại' }));
      fireEvent.click(await screen.findByRole(
        'checkbox', { name: 'Chọn Many 150' }));
      expect(createButton()).not.toBeDisabled();
    });

  it('dialog cannot close mid-create; success still navigates', async () => {
    let resolveCreate!: (t: ThreadDto) => void;
    const createThread = vi.fn(() => new Promise<ThreadDto>(
      (resolve) => { resolveCreate = resolve; }));
    const manager = pagedManager([HANAH], createThread);
    const ws = renderWorkspace({ manager });
    await openPicker();
    fireEvent.click(await screen.findByRole(
      'checkbox', { name: 'Chọn Hanah' }));
    fireEvent.click(createButton());
    expect(await screen.findByRole(
      'button', { name: 'Đang tạo…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Hủy' }))
      .toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog',
      { name: 'Cuộc trò chuyện mới' })).toBeInTheDocument();
    resolveCreate(thread('t-new', 'dm', [HANAH]));
    await waitFor(() => expect(screen.queryByRole(
      'dialog', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument());
    expect(ws.onSelectThread).toHaveBeenCalledWith(
      't-new', expect.objectContaining({ mode: 'messages' }));
  });

  it('create failure keeps the selection for retry', async () => {
    const createThread = vi.fn()
      .mockRejectedValueOnce(new ApiError(
        'FORBIDDEN', 403,
        'Chỉ Chủ sở hữu mới tạo được cuộc trò chuyện.'))
      .mockResolvedValueOnce(thread('t-new', 'group', [HANAH, PETER]));
    const manager = pagedManager([HANAH, PETER], createThread);
    renderWorkspace({ manager });
    await openPicker();
    fireEvent.click(await screen.findByRole(
      'checkbox', { name: 'Chọn Hanah' }));
    fireEvent.click(screen.getByRole(
      'checkbox', { name: 'Chọn Peter' }));
    fireEvent.click(createButton());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Chỉ Chủ sở hữu mới tạo được cuộc trò chuyện.');
    expect(screen.getByRole('dialog',
      { name: 'Cuộc trò chuyện mới' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Chọn Hanah' }))
      .toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Chọn Peter' }))
      .toBeChecked();
    expect(screen.getByRole(
      'button', { name: 'Bỏ chọn Hanah' })).toBeInTheDocument();

    fireEvent.click(createButton());
    await waitFor(() => expect(screen.queryByRole(
      'dialog', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument());
    expect(createThread).toHaveBeenCalledTimes(2);
    expect(createThread).toHaveBeenLastCalledWith({
      kind: 'group',
      memberAgentHandles: ['muse-hanah', 'muse-peter'],
    });
  });
});
