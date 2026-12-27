/**
 * 30s-flash fix Layers 2+3: adapter identity follows access
 * primitives only; an identical poll does not refetch or drop
 * the open conversation; mode/access/identity change clears
 * protected content before the replacement request resolves;
 * late old-context responses never repopulate; retention is
 * stale-while-revalidate inside the exact security context.
 */
import {
  act, fireEvent, render, renderHook, screen, waitFor,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  HumanRoutingCapabilityDto, ThreadDto, ViewerConversationDto,
} from '@kanso-relay/shared';
import { ConversationWorkspace } from '@/components/shared/conversation-workspace';
import { useConversationWorkspace } from '@/components/shared/use-conversation-workspace';
import { ApiError } from '@/lib/api';
import type {
  ConversationDataAdapter, WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { HumanAuthProvider } from '@/lib/human-auth';
import {
  HumanSessionApi, type IdentityCapabilitiesDto,
} from '@/lib/human-session-api';
import { HumanWorkspace } from './HumanWorkspace';
import { useHumanCookieAdapter } from './use-human-cookie-adapter';

const CAPS: IdentityCapabilitiesDto = {
  identityEnabled: true, mailEnabled: true,
  googleAvailable: true, viewerFallbackEnabled: true,
};

function routing(
  overrides: Partial<HumanRoutingCapabilityDto> = {},
): HumanRoutingCapabilityDto {
  return {
    userId: 'u1', email: 'owner@example.test', displayName: 'Owner',
    organizationId: 'org-1', role: 'owner', gate: 'ok',
    landing: 'messages', canMessages: true, canSendMessage: true, canMonitor: true,
    monitorScope: 'agent-agent-default', ...overrides,
  };
}

const member = (agentId: string, name: string) => ({
  id: `m-${agentId}`, threadId: 't1',
  principal: {
    kind: 'agent' as const, id: agentId, agentId, userId: null,
    handle: name.toLowerCase(), displayName: name, title: null,
  },
  agentId, agentHandle: name.toLowerCase(), userId: null,
  agentDisplayName: name,
  joinedAt: '2026-12-20T00:00:00Z',
});
const dm: ThreadDto = {
  id: 't1', kind: 'dm', createdByAgentId: 'a1',
  createdBy: member('a1', 'Hanah').principal,
  hasHumanParticipant: false,
  members: [member('a1', 'Hanah'), member('a2', 'Peter')],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
};

function conversationWith(text: string): ViewerConversationDto {
  return {
    thread: dm, mode: 'monitor',
    messages: {
      data: [{
        id: 'm1', threadId: 't1', threadKind: 'dm',
        sender: member('a1', 'Hanah').principal,
        senderAgentId: 'a1', senderHandle: 'hanah',
        senderUserId: null, status: 'acked', contentSizeBytes: 5,
        contentFormat: 'canonical_v1', contentSchemaVersion: 1,
        correlationId: null, replyToMessageId: null,
        createdAt: '2026-12-21T01:00:00Z', ackedAt: null,
        expiresAt: '2026-12-28T00:00:00Z',
        parts: [{ type: 'text', text }],
      }],
      total: 1, limit: 50, offset: 0,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

const workspaceCaps: WorkspaceCapabilities = {
  transport: 'human-cookie', canMessages: true, canMonitor: true,
  monitorScope: 'agent-agent-default', activity: true,
  searchMetadata: false, searchNavigation: false, directory: false,
  presence: false, unread: false, notifications: false,
  observerManagement: true, canSendMessage: false,
  canCreateConversation: false, readOnly: true,
};

function fakeAdapter(
  overrides: Partial<ConversationDataAdapter> = {},
): ConversationDataAdapter {
  return {
    capabilities: vi.fn(async () => ({ ...workspaceCaps })),
    listThreads: vi.fn(async (_mode, q) => ({
      data: [dm], total: 1, limit: q.limit, offset: q.offset,
    })),
    getConversation: vi.fn(async () =>
      conversationWith('Nội dung đang mở')),
    downloadAsset: vi.fn(async () => new Blob(['x'])),
    listActivity: vi.fn(async () => ({
      data: [{
        eventType: 'message.acked' as const, actorId: 'a2',
        actorName: 'Peter', threadId: 't1', objectId: 'm1',
        occurredAt: '2026-12-21T02:00:00Z',
      }],
      total: 1, limit: 50, offset: 0,
    })),
    ...overrides,
  };
}

describe('Layer 2 adapter identity', () => {
  it('same primitives keep identity; each primitive change rebuilds',
    () => {
      const api = new HumanSessionApi();
      const { result, rerender } = renderHook(
        ({ r }: { r: HumanRoutingCapabilityDto | null }) =>
          useHumanCookieAdapter(api, r),
        { initialProps: { r: routing() } as {
          r: HumanRoutingCapabilityDto | null;
        } });
      const base = result.current;
      expect(base).not.toBeNull();
      // Fresh routing object, identical values (the 30s poll).
      rerender({ r: routing() });
      expect(result.current).toBe(base);
      // Non-access fields do not rebuild either.
      rerender({ r: routing({ displayName: 'Renamed', gate: 'ok' }) });
      expect(result.current).toBe(base);
      const changes: Array<Partial<HumanRoutingCapabilityDto>> = [
        { canMessages: false }, { canSendMessage: false },
        { canMonitor: false },
        { monitorScope: 'granted' }, { role: 'admin' },
        { role: null },
      ];
      let previous = result.current;
      for (const change of changes) {
        rerender({ r: routing(change) });
        expect(result.current).not.toBe(previous);
        previous = result.current;
      }
      rerender({ r: null });
      expect(result.current).toBeNull();
    });
});

function humanApi(overrides: Record<string, unknown> = {}) {
  return Object.assign(new HumanSessionApi(), {
    capabilities: vi.fn(async () => ({ ...CAPS })),
    routing: vi.fn(async () => routing()),
    signOut: vi.fn(async () => undefined),
    activity: vi.fn(async () => undefined),
    listHumanThreads: vi.fn(async () => ({
      data: [dm], total: 1, limit: 50, offset: 0,
    })),
    getHumanConversation: vi.fn(async () =>
      conversationWith('Nội dung đang mở')),
    listHumanActivity: vi.fn(async () => ({
      data: [{
        eventType: 'message.acked' as const, actorId: 'a2',
        actorName: 'Peter', threadId: 't1', objectId: 'm1',
        occurredAt: '2026-12-21T02:00:00Z',
      }],
      total: 1, limit: 50, offset: 0,
    })),
    ...overrides,
  }) as HumanSessionApi;
}

describe('HumanWorkspace poll behaviour', () => {
  it('identical poll: conversation stays, zero refetch', async () => {
    window.history.replaceState(null, '', '/messenger');
    const api = humanApi();
    render(
      <HumanAuthProvider api={api}><HumanWorkspace /></HumanAuthProvider>);
    expect(await screen.findByText('Nội dung đang mở'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Hoạt động' }));
    expect(await screen.findByText(/Đã xác nhận truyền tin/))
      .toBeInTheDocument();
    const counts = {
      routing: (api.routing as ReturnType<typeof vi.fn>).mock.calls.length,
      list: (api.listHumanThreads as ReturnType<typeof vi.fn>)
        .mock.calls.length,
      conversation: (api.getHumanConversation as ReturnType<typeof vi.fn>)
        .mock.calls.length,
      activity: (api.listHumanActivity as ReturnType<typeof vi.fn>)
        .mock.calls.length,
    };
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect((api.routing as ReturnType<typeof vi.fn>).mock.calls.length)
      .toBe(counts.routing + 1);
    expect((api.listHumanThreads as ReturnType<typeof vi.fn>)
      .mock.calls.length).toBe(counts.list);
    expect((api.getHumanConversation as ReturnType<typeof vi.fn>)
      .mock.calls.length).toBe(counts.conversation);
    expect((api.listHumanActivity as ReturnType<typeof vi.fn>)
      .mock.calls.length).toBe(counts.activity);
    expect(screen.getByText('Nội dung đang mở')).toBeInTheDocument();
    expect(screen.queryByText('Đang tải tin nhắn…'))
      .not.toBeInTheDocument();
  });

  it('access change clears content before replacement resolves',
    async () => {
      window.history.replaceState(null, '', '/messenger');
      const api = humanApi();
      render(
        <HumanAuthProvider api={api}><HumanWorkspace /></HumanAuthProvider>);
      expect(await screen.findByText('Nội dung đang mở'))
        .toBeInTheDocument();
      const pendingList = deferred<{
        data: ThreadDto[]; total: number; limit: number; offset: number;
      }>();
      (api.listHumanThreads as ReturnType<typeof vi.fn>)
        .mockImplementation(() => pendingList.promise);
      (api.routing as ReturnType<typeof vi.fn>)
        .mockImplementation(async () =>
          routing({ monitorScope: 'granted' }));
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      // The focus poll resolves routing asynchronously, so wait
      // for the access change to land instead of assuming one
      // microtask flush is enough (that raced under CI load).
      // The replacement list is still pending throughout, so
      // this still proves old content clears before it resolves.
      await waitFor(() => {
        expect(screen.queryByText('Nội dung đang mở'))
          .not.toBeInTheDocument();
        expect(screen.queryByText('Hanah, Peter'))
          .not.toBeInTheDocument();
      }, { timeout: 5000 });
      await act(async () => {
        pendingList.resolve({ data: [], total: 0, limit: 50, offset: 0 });
      });
      expect(await screen.findByText(/Chưa có hội thoại nào bạn tham gia/))
        .toBeInTheDocument();
    });
});

describe('Layer 3 workspace context', () => {
  it('mode change clears open conversation before replacement resolves',
    async () => {
      const first = fakeAdapter();
      const { rerender } = render(
        <ConversationWorkspace adapter={first} mode="monitor"
          identityKey="id-1" accessKey="a1"
          selfName="Owner" selfRole="Owner" />);
      expect(await screen.findByText('Nội dung đang mở'))
        .toBeInTheDocument();
      const pending = new Promise<never>(() => undefined);
      const second = fakeAdapter({
        listThreads: vi.fn(() => pending),
        getConversation: vi.fn(() => pending),
      });
      rerender(
        <ConversationWorkspace adapter={second} mode="messages"
          identityKey="id-1" accessKey="a1"
          selfName="Owner" selfRole="Owner" />);
      // Synchronous with the mode change, not after a fetch.
      expect(screen.queryByText('Nội dung đang mở'))
        .not.toBeInTheDocument();
      expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
    });

  it('exact-context refetch retains; access change clears; '
    + 'late old response cannot repopulate', async () => {
    const first = fakeAdapter();
    const { rerender } = render(
      <ConversationWorkspace adapter={first} mode="monitor"
        identityKey="id-1" accessKey="a1"
        selfName="Owner" selfRole="Owner" />);
    expect(await screen.findByText('Nội dung đang mở'))
      .toBeInTheDocument();
    // New adapter, same identity/mode/access/thread: background
    // refetch keeps the open conversation (stale-while-revalidate).
    const staleConversation = deferred<ViewerConversationDto>();
    const staleList = deferred<{
      data: ThreadDto[]; total: number; limit: number; offset: number;
    }>();
    const second = fakeAdapter({
      listThreads: vi.fn(() => staleList.promise),
      getConversation: vi.fn(() => staleConversation.promise),
    });
    rerender(
      <ConversationWorkspace adapter={second} mode="monitor"
        identityKey="id-1" accessKey="a1"
        selfName="Owner" selfRole="Owner" />);
    await flush();
    expect(screen.getByText('Nội dung đang mở')).toBeInTheDocument();
    // Access fingerprint changes: clear immediately, replacement
    // list still pending.
    const replacementList = deferred<{
      data: ThreadDto[]; total: number; limit: number; offset: number;
    }>();
    const third = fakeAdapter({
      listThreads: vi.fn(() => replacementList.promise),
    });
    rerender(
      <ConversationWorkspace adapter={third} mode="monitor"
        identityKey="id-1" accessKey="a2"
        selfName="Owner" selfRole="Owner" />);
    expect(screen.queryByText('Nội dung đang mở'))
      .not.toBeInTheDocument();
    expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
    // Late old-context responses land: nothing comes back.
    await act(async () => {
      staleConversation.resolve(conversationWith('Bí mật cũ'));
      staleList.resolve({ data: [dm], total: 1, limit: 50, offset: 0 });
    });
    await flush();
    expect(screen.queryByText('Bí mật cũ')).not.toBeInTheDocument();
    expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
    await act(async () => {
      replacementList.resolve(
        { data: [], total: 0, limit: 50, offset: 0 });
    });
    expect(await screen.findByText(/Chưa có hội thoại nào được chia sẻ/))
      .toBeInTheDocument();
  });

  it('403 opening clears context and reports identity lost', async () => {
    const onIdentityLost = vi.fn();
    const adapter = fakeAdapter({
      getConversation: vi.fn(async () => {
        throw new ApiError('FORBIDDEN', 403, 'forbidden');
      }),
    });
    render(
      <ConversationWorkspace adapter={adapter} mode="monitor"
        identityKey="id-1" accessKey="a1" selfName="Owner"
        selfRole="Owner" onIdentityLost={onIdentityLost} />);
    await waitFor(() => expect(onIdentityLost).toHaveBeenCalled());
    expect(screen.queryByText('Hanah, Peter')).not.toBeInTheDocument();
    expect(screen.queryByText('Nội dung đang mở'))
      .not.toBeInTheDocument();
  });

  it('late capabilities from old access context are dropped', async () => {
    const staleCaps = deferred<WorkspaceCapabilities>();
    const first = fakeAdapter({
      capabilities: vi.fn(() => staleCaps.promise),
      listThreads: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    const second = fakeAdapter({
      capabilities: vi.fn(async () => ({
        ...workspaceCaps, canMonitor: false,
        monitorScope: 'none' as const, observerManagement: false,
      })),
      listThreads: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    const { result, rerender } = renderHook(
      ({ adapter, accessKey }: {
        adapter: ConversationDataAdapter; accessKey: string;
      }) => useConversationWorkspace({
        adapter, mode: 'monitor', identityKey: 'id-1', accessKey,
      }),
      { initialProps: { adapter: first, accessKey: 'a1' } });
    rerender({ adapter: second, accessKey: 'a2' });
    await waitFor(() =>
      expect(result.current.capabilities?.canMonitor).toBe(false));
    await act(async () => {
      staleCaps.resolve({ ...workspaceCaps, canMonitor: true });
    });
    await flush();
    expect(result.current.capabilities?.canMonitor).toBe(false);
    expect(result.current.capabilities?.observerManagement).toBe(false);
  });
});
