/**
 * UI-parity regression: equal-scope fixtures through both
 * transports must render the same workspace (FilterTabs, right
 * rail Info/Documents/Activity, server order, bubble sides);
 * capability-false surfaces stay absent; access loss clears
 * stale content. Fixtures are simulated data, labelled as such.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ThreadDto, ViewerConversationDto } from '@kanso-relay/shared';
import { ApiError } from '@/lib/api';
import type {
  ConversationDataAdapter, OwnerObserverManager,
  WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { ConversationWorkspace } from './conversation-workspace';

const member = (agentId: string, name: string, title?: string) => ({
  id: `m-${agentId}`, threadId: 't1',
  principal: {
    kind: 'agent' as const, id: agentId, agentId, userId: null,
    handle: name.toLowerCase(), displayName: name,
    title: title ?? null,
  },
  agentId, agentHandle: name.toLowerCase(), userId: null,
  agentDisplayName: name, agentTitle: title ?? null,
  joinedAt: '2026-12-20T00:00:00Z',
});
const sender = (agentId: string, name: string) => ({
  kind: 'agent' as const, id: agentId, agentId, userId: null,
  handle: name, displayName: null, title: null,
});
const dm: ThreadDto = {
  id: 't1', kind: 'dm', createdByAgentId: 'a1',
  createdBy: sender('a1', 'hanah'), hasHumanParticipant: false,
  members: [member('a1', 'Hanah', 'Chief Agent'),
    member('a2', 'Peter', 'Content Marketing Specialist')],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
};
const group: ThreadDto = {
  ...dm, id: 't2', kind: 'group',
  members: [...dm.members, member('a3', 'Ethan')],
  updatedAt: '2026-12-21T01:00:00Z',
};
const conversation: ViewerConversationDto = {
  thread: dm, mode: 'monitor',
  messages: {
    data: [
      {
        id: 'm1', threadId: 't1', threadKind: 'dm',
        sender: sender('a1', 'hanah'),
        senderAgentId: 'a1', senderHandle: 'hanah', senderUserId: null,
        status: 'acked', contentSizeBytes: 5,
        contentFormat: 'canonical_v1', contentSchemaVersion: 1,
        correlationId: null, replyToMessageId: null,
        createdAt: '2026-12-21T01:00:00Z', ackedAt: null,
        expiresAt: '2026-12-28T00:00:00Z', parts: [{ type: 'text', text: 'Việc mới nhất' }],
      },
      {
        id: 'm2', threadId: 't1', threadKind: 'dm',
        sender: sender('a2', 'peter'),
        senderAgentId: 'a2', senderHandle: 'peter', senderUserId: null,
        status: 'acked', contentSizeBytes: 5,
        contentFormat: 'canonical_v1', contentSchemaVersion: 1,
        correlationId: null, replyToMessageId: null,
        createdAt: '2026-12-21T02:00:00Z', ackedAt: null,
        expiresAt: '2026-12-28T00:00:00Z',
        dispositions: [{
          messageId: 'm2', recipientAgentId: 'a3',
          recipientHandle: 'muse-ethan', recipientDisplayName: 'Ethan',
          disposition: 'quarantined',
          reasonCode: 'untrusted_sender',
          recordedAt: '2026-12-21T02:05:00Z', duplicate: false,
        }],
        parts: [
          { type: 'text', text: 'Đã nhận việc' },
          {
            type: 'file', assetId: 'asset-1', filename: 'bao-cao.md',
            mimeType: 'text/markdown', sizeBytes: 128, sha256: 'a'.repeat(64),
          },
        ],
      },
    ],
    total: 2, limit: 50, offset: 0,
  },
};

function caps(
  transport: WorkspaceCapabilities['transport'],
): WorkspaceCapabilities {
  const human = transport === 'human-cookie';
  return {
    transport, canMessages: true, canMonitor: true,
    monitorScope: human ? 'agent-agent-default' : 'granted',
    activity: true, searchMetadata: !human, searchNavigation: !human,
    directory: false, presence: false, unread: !human,
    notifications: !human, observerManagement: human, canSendMessage: false,
    canCreateConversation: false, readOnly: true,
  };
}

function fakeAdapter(
  transport: WorkspaceCapabilities['transport'],
  overrides: Partial<ConversationDataAdapter> = {},
): ConversationDataAdapter {
  return {
    capabilities: vi.fn(async () => caps(transport)),
    listThreads: vi.fn(async (_mode, q) => ({
      data: q.kind === 'group' ? [group]
        : q.kind === 'dm' ? [dm] : [dm, group],
      total: 2, limit: q.limit, offset: q.offset,
    })),
    getConversation: vi.fn(async () => conversation),
    downloadAsset: vi.fn(async () => new Blob(['x'])),
    listActivity: vi.fn(async () => ({
      data: [{
        eventType: 'message.acked' as const, actorId: 'a2',
        actorName: 'Peter', threadId: 't1', objectId: 'm2',
        occurredAt: '2026-12-21T02:00:00Z',
      }],
      total: 1, limit: 50, offset: 0,
    })),
    ...(transport === 'viewer-token'
      ? { searchMetadata: vi.fn(async () => ({ data: [], total: 0, limit: 50 })) }
      : {}),
    ...overrides,
  };
}

function renderWs(
  adapter: ConversationDataAdapter,
  extra: Record<string, unknown> = {},
) {
  return render(
    <ConversationWorkspace adapter={adapter} mode="monitor"
      identityKey="id-1" selfName="Owner" selfRole="Owner" {...extra} />);
}

describe.each(['viewer-token', 'human-cookie'] as const)(
  'parity workspace (%s)', (transport) => {
    it('FilterTabs, rail tabs, server order, bubble sides, docs/activity', async () => {
      const adapter = fakeAdapter(transport);
      renderWs(adapter, { unreadByThread: { t1: 3 }, ownAgentId: 'a1' });
      expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
      for (const label of ['Tất cả', 'Trực tiếp', 'Nhóm',
        'Thông tin', 'File', 'Hoạt động']) {
        expect(screen.getByRole('tab', { name: label })).toBeInTheDocument();
      }
      // Server order preserved: dm (newer) listed before group.
      const items = screen.getAllByRole('list')[0].querySelectorAll('button');
      expect(items[0].textContent).toContain('Hanah');
      // Monitor DM: both names main line; subline pairs each
      // title with its owner in list row and chat header.
      expect(items[0].textContent).toContain(
        'Hanah: Chief Agent · Peter: Content Marketing Specialist');
      expect(screen.getByRole('heading', { name: 'Hanah, Peter' }))
        .toBeInTheDocument();
      // Monitor dm: creator left, other right.
      expect(screen.getByText('Việc mới nhất').closest('article')?.className)
        .toContain('mr-auto');
      expect(screen.getByText('Đã nhận việc').closest('article')?.className)
        .toContain('ml-auto');
      // Unread badge only where capability allows it.
      if (transport === 'viewer-token') {
        expect(screen.getByLabelText('3 tin chưa đọc')).toBeInTheDocument();
      } else {
        expect(screen.queryByLabelText('3 tin chưa đọc')).not.toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
      await waitFor(() => expect(adapter.listThreads)
        .toHaveBeenCalledWith('monitor',
          expect.objectContaining({ kind: 'group' })));
      fireEvent.click(screen.getByRole('tab', { name: 'Trực tiếp' }));
      expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('tab', { name: 'File' }));
      expect(await screen.findByText(/File trong tối đa 50 tin đã tải/))
        .toBeInTheDocument();
      // Monitor mode: short label beside the time, real name,
      // full explanation in the shared tooltip (Owner 2026-12-26).
      const label = screen.getByRole('button', {
        name: 'Không được Ethan xử lý — xem lý do',
      });
      expect(label.textContent).toBe('Không được Ethan xử lý');
      expect(label.closest('[data-disposition-label]')?.parentElement?.textContent)
        .toContain('Không được Ethan xử lý');
      expect(screen.queryByText(/@muse-ethan/)).not.toBeInTheDocument();
      fireEvent.focus(label);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        'Ethan không xử lý tin này vì Peter và Ethan chưa được '
        + 'kết nối quyền giao việc.');
      fireEvent.click(screen.getByRole('tab', { name: 'Hoạt động' }));
      expect(await screen.findByText(/Đã xác nhận truyền tin \(ACK\) · Peter/))
        .toBeInTheDocument();
      expect(adapter.listActivity).toHaveBeenCalledWith(
        'monitor', 't1', { limit: 50, offset: 0 });
    });
  });

describe('capability-false surfaces', () => {
  it('token workspace never touches observer manager, even if passed', async () => {
    const manager: OwnerObserverManager = {
      identityApi: {} as OwnerObserverManager['identityApi'],
      listThreadViewers: vi.fn(async () => ({
        viewers: [], canManageViewers: true,
      })),
    };
    renderWs(fakeAdapter('viewer-token'), { observerManager: manager });
    expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
    expect(manager.listThreadViewers).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Thêm người quan sát' }))
      .not.toBeInTheDocument();
  });

  it('human Messages empty state is honest, tabs still work', async () => {
    const adapter = fakeAdapter('human-cookie', {
      listThreads: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    render(
      <ConversationWorkspace adapter={adapter} mode="messages"
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    expect(await screen.findByText(/Chưa có hội thoại nào bạn tham gia/))
      .toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Cá nhân' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Nhóm' })).toBeInTheDocument();
  });
});

describe('access loss and identity switch', () => {
  it('404 opening clears conversation and deselects the thread', async () => {
    const adapter = fakeAdapter('human-cookie', {
      getConversation: vi.fn(async () => {
        throw new ApiError('NOT_FOUND', 404, 'not found');
      }),
    });
    renderWs(adapter);
    expect(await screen.findByText(/không còn khả dụng/)).toBeInTheDocument();
    expect(screen.queryByText('Việc mới nhất')).not.toBeInTheDocument();
    expect(screen.getByText('Chọn một hội thoại')).toBeInTheDocument();
  });

  it('401 clears context and reports identity lost', async () => {
    const onIdentityLost = vi.fn();
    const adapter = fakeAdapter('human-cookie', {
      listThreads: vi.fn(async () => {
        throw new ApiError('UNAUTHORIZED', 401, 'expired');
      }),
    });
    renderWs(adapter, { onIdentityLost });
    await waitFor(() => expect(onIdentityLost).toHaveBeenCalled());
    expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
  });

  it('identity switch clears previous data before new load resolves', async () => {
    const first = fakeAdapter('viewer-token');
    const pending = new Promise<never>(() => undefined);
    const second = fakeAdapter('human-cookie', {
      listThreads: vi.fn(() => pending),
    });
    const { rerender } = renderWs(first);
    expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
    rerender(
      <ConversationWorkspace adapter={second} mode="monitor"
        identityKey="id-2" selfName="Other" selfRole="Monitor" />);
    await waitFor(() =>
      expect(screen.queryByText('Việc mới nhất')).not.toBeInTheDocument());
    expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
  });
});


describe('agent name/title lines (Owner 2026-12-26)', () => {
  it('Messages DM participant sees counterpart name + title only', async () => {
    render(
      <ConversationWorkspace adapter={fakeAdapter('viewer-token')}
        mode="messages" ownAgentId="a1" identityKey="id-1"
        selfName="Hanah" selfRole="Chief Agent" />);
    expect(await screen.findByRole('heading', { name: 'Peter' }))
      .toBeInTheDocument();
    const items = screen.getAllByRole('list')[0]
      .querySelectorAll('button');
    expect(items[0].textContent).toContain('Peter');
    expect(items[0].textContent)
      .toContain('Content Marketing Specialist');
    expect(items[0].textContent).not.toContain('Hanah');
    expect(items[0].textContent).not.toContain('Chief Agent');
    // Group row keeps member names + kind/count, no title line.
    expect(items[1].textContent).toContain('Hanah, Peter, Ethan');
    expect(items[1].textContent).toContain('Nhóm · 3 thành viên');
  });
});

describe('stale download and per-mode list scroll (Codex PR #54)', () => {
  it('stale download 404 does not clear the newly opened thread', async () => {
    let rejectDownload!: (e: unknown) => void;
    const pending = new Promise<Blob>((_res, rej) => { rejectDownload = rej; });
    const adapter = fakeAdapter('human-cookie', {
      downloadAsset: vi.fn(() => pending),
    });
    renderWs(adapter);
    expect(await screen.findByText('Đã nhận việc')).toBeInTheDocument();
    expect(screen.getByRole('button', {
      name: 'Không được Ethan xử lý — xem lý do',
    })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải xuống' })[0]);
    // Move to the group thread before the download fails.
    const items = screen.getAllByRole('list')[0].querySelectorAll('button');
    fireEvent.click(items[1]);
    await waitFor(() => expect(adapter.getConversation)
      .toHaveBeenCalledWith('monitor', 't2', expect.anything()));
    rejectDownload(new ApiError('NOT_FOUND', 404, 'gone'));
    await actFlush();
    expect(screen.queryByText(/không còn khả dụng/)).not.toBeInTheDocument();
    expect(screen.queryByText('Chọn một hội thoại')).not.toBeInTheDocument();
  });

  it('current download 404 still clears the open thread', async () => {
    let rejectDownload!: (e: unknown) => void;
    const pending = new Promise<Blob>((_res, rej) => { rejectDownload = rej; });
    const adapter = fakeAdapter('human-cookie', {
      downloadAsset: vi.fn(() => pending),
    });
    renderWs(adapter);
    expect(await screen.findByText('Đã nhận việc')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải xuống' })[0]);
    rejectDownload(new ApiError('NOT_FOUND', 404, 'gone'));
    expect(await screen.findByText(/không còn khả dụng/)).toBeInTheDocument();
    expect(screen.getByText('Chọn một hội thoại')).toBeInTheDocument();
  });

  it.each([401, 403])(
    'download %s after unmount + replacement login keeps new session',
    async (status) => {
      let rejectDownload!: (e: unknown) => void;
      const pending = new Promise<Blob>((_res, rej) => {
        rejectDownload = rej;
      });
      const onIdentityLost = vi.fn();
      const first = fakeAdapter('viewer-token', {
        downloadAsset: vi.fn(() => pending),
      });
      const view = renderWs(first, { onIdentityLost });
      expect(await screen.findByText('Đã nhận việc')).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: 'Tải xuống' })[0]);
      view.unmount();
      // Replacement login mounts a fresh workspace/identity.
      const onIdentityLost2 = vi.fn();
      render(
        <ConversationWorkspace adapter={fakeAdapter('viewer-token')}
          mode="monitor" identityKey="id-2" selfName="Other"
          selfRole="Viewer" onIdentityLost={onIdentityLost2} />);
      expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
      rejectDownload(new ApiError('UNAUTHORIZED', status, 'expired'));
      await actFlush();
      expect(onIdentityLost).not.toHaveBeenCalled();
      expect(onIdentityLost2).not.toHaveBeenCalled();
      expect(screen.getByText('Việc mới nhất')).toBeInTheDocument();
    });

  it('list scroll is kept per mode and dropped on identity switch', async () => {
    const adapter = fakeAdapter('human-cookie');
    const { container, rerender } = renderWs(adapter);
    expect(await screen.findByText('Việc mới nhất')).toBeInTheDocument();
    const list = () => container.querySelector('[data-list-scroll]') as HTMLElement;
    list().scrollTop = 120;
    fireEvent.scroll(list());
    rerender(
      <ConversationWorkspace adapter={adapter} mode="messages"
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    await waitFor(() => expect(list().scrollTop).toBe(0));
    list().scrollTop = 30;
    fireEvent.scroll(list());
    rerender(
      <ConversationWorkspace adapter={adapter} mode="monitor"
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    await waitFor(() => expect(list().scrollTop).toBe(120));
    rerender(
      <ConversationWorkspace adapter={adapter} mode="messages"
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    await waitFor(() => expect(list().scrollTop).toBe(30));
    rerender(
      <ConversationWorkspace adapter={adapter} mode="messages"
        identityKey="id-2" selfName="Other" selfRole="Monitor" />);
    await waitFor(() => expect(list().scrollTop).toBe(0));
  });
});

async function actFlush() {
  await waitFor(() => undefined);
  await new Promise((r) => setTimeout(r, 0));
}

describe('disposition visibility (ADR-0031)', () => {
  it('Messages mode hides disposition labels and activity events', async () => {
    const adapter = fakeAdapter('viewer-token', {
      listActivity: vi.fn(async () => ({
        data: [{
          eventType: 'message.quarantined' as const, actorId: 'a3',
          actorName: 'Ethan', threadId: 't1', objectId: 'm2',
          occurredAt: '2026-12-21T02:05:00Z',
        }],
        total: 1, limit: 50, offset: 0,
      })),
    });
    renderWs(adapter, { mode: 'messages' });
    expect(await screen.findByText('Đã nhận việc')).toBeInTheDocument();
    expect(screen.queryByText(/Không được .* xử lý/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Hoạt động' }));
    await waitFor(() => expect(adapter.listActivity).toHaveBeenCalled());
    expect(screen.queryByText(/Tin bị cách ly/)).not.toBeInTheDocument();
  });

  it('Monitor group shows one label per quarantining recipient', async () => {
    // Group fixture pins the multi-label rendering (two
    // recipients, wrapping meta row). Trial source for the
    // single-label form: Owner's 2026-12-26 20:57 Monitor
    // screenshot of the Hanah/Tony/Ethan group.
    const groupConversation: ViewerConversationDto = {
      thread: group, mode: 'monitor',
      messages: {
        data: [{
          id: 'g1', threadId: 't2', threadKind: 'group',
          sender: sender('a3', 'ethan'),
          senderAgentId: 'a3', senderHandle: 'ethan',
          senderUserId: null,
          status: 'acked', contentSizeBytes: 5,
          contentFormat: 'canonical_v1', contentSchemaVersion: 1,
          correlationId: null, replyToMessageId: null,
          createdAt: '2026-12-21T03:00:00Z', ackedAt: null,
          expiresAt: '2026-12-28T00:00:00Z',
          dispositions: ['a1', 'a2'].map((recipientAgentId) => ({
            messageId: 'g1', recipientAgentId,
            recipientHandle: recipientAgentId === 'a1'
              ? 'muse-hanah' : 'muse-peter',
            recipientDisplayName: recipientAgentId === 'a1'
              ? 'Hanah' : 'Peter',
            disposition: 'quarantined' as const,
            reasonCode: 'untrusted_sender' as const,
            recordedAt: '2026-12-21T03:05:00Z', duplicate: false,
          })),
          parts: [{ type: 'text', text: 'Tin nhóm mô phỏng' }],
        }],
        total: 1, limit: 50, offset: 0,
      },
    };
    const adapter = fakeAdapter('human-cookie', {
      listThreads: vi.fn(async (_mode, q) => ({
        data: [group], total: 1, limit: q.limit, offset: q.offset,
      })),
      getConversation: vi.fn(async () => groupConversation),
    });
    renderWs(adapter);
    expect(await screen.findByText('Tin nhóm mô phỏng'))
      .toBeInTheDocument();
    for (const name of ['Hanah', 'Peter']) {
      expect(screen.getByRole('button', {
        name: `Không được ${name} xử lý — xem lý do`,
      })).toBeInTheDocument();
    }
    const meta = screen.getByText('Tin nhóm mô phỏng')
      .closest('article')?.querySelector('[data-disposition-label]')
      ?.parentElement;
    expect(meta?.className).toContain('flex-wrap');
  });
});

describe('decision card in the shared timeline (simulated)', () => {
  const decisionConversation = {
    ...conversation,
    messages: {
      ...conversation.messages,
      data: [{
        ...conversation.messages.data[0],
        parts: [
          {
            type: 'text',
            text: 'Chọn hướng nào?\n1. Phương án A\n2. Phương án B',
          },
          {
            type: 'data',
            data: {
              kind: 'decision_request', schema_version: 1,
              decision_id: 'dec-1', question: 'Chọn hướng nào?',
              options: [
                { id: 'a', label: 'Phương án A' },
                { id: 'b', label: 'Phương án B' },
              ],
              deciders: [{
                kind: 'human', id: 'u1', display_name: 'Anh Trần',
              }],
              expires_at: '2027-01-04T00:00:00.000Z',
            },
          },
        ],
        decision: {
          decision_id: 'dec-1', status: 'pending',
          can_resolve: true, can_cancel: true,
          expires_at: '2027-01-04T00:00:00.000Z',
        },
      }],
      total: 1,
    },
  } as unknown as ViewerConversationDto;

  it('Monitor: card is clickable, no composer, no raw JSON', async () => {
    const resolveDecision = vi.fn(async () => ({}));
    const cancelDecision = vi.fn(async () => ({}));
    const adapter = fakeAdapter('human-cookie', {
      getConversation: vi.fn(async () => decisionConversation),
      resolveDecision, cancelDecision,
    });
    renderWs(adapter);
    const option = await screen.findByRole(
      'button', { name: 'Phương án A' });
    expect(screen.queryByText(/1\. Phương án A/))
      .not.toBeInTheDocument();
    expect(document.body.textContent)
      .not.toContain('decision_request');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByText(/Chỉ xem — Monitor/)).toBeInTheDocument();
    // Monitor's only write exception is choosing an option:
    // no cancel button even when the DTO says can_cancel.
    expect(screen.queryByRole('button', { name: 'Hủy thẻ quyết định' }))
      .not.toBeInTheDocument();
    fireEvent.click(option);
    expect(await screen.findByText(/Đã chọn: Phương án A/))
      .toBeInTheDocument();
    expect(resolveDecision).toHaveBeenCalledWith(
      't1', 'dec-1', 'a', expect.any(String));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('Messenger: same card beside the free-text composer', async () => {
    const adapter = fakeAdapter('human-cookie', {
      capabilities: vi.fn(async () => ({
        ...caps('human-cookie'),
        canSendMessage: true, readOnly: false,
      })),
      getConversation: vi.fn(async () => ({
        ...decisionConversation, mode: 'messages' as const,
      })),
      resolveDecision: vi.fn(async () => ({})),
      cancelDecision: vi.fn(async () => ({})),
      sendMessage: vi.fn(async () => ({})) as never,
      uploadAttachment: vi.fn(async () => ({})) as never,
    });
    render(
      <ConversationWorkspace adapter={adapter} mode="messages"
        identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    expect(await screen.findByRole(
      'button', { name: 'Phương án B' })).toBeEnabled();
    // Free text stays available and does not close the card.
    expect(screen.getByRole('textbox')).toBeInTheDocument();
    expect(screen.getByText('Đang chờ quyết định'))
      .toBeInTheDocument();
    // Messenger keeps the cancel control for requester/Owner.
    expect(screen.getByRole('button', { name: 'Hủy thẻ quyết định' }))
      .toBeEnabled();
  });
});
