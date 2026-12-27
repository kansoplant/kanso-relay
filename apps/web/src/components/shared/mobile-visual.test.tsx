/**
 * Mobile visual M1–M3 regressions (simulated data): bottom-nav
 * capability variant, loaded-scope metadata search + segmented
 * filter tabs, short thread times, and the slide-over animation
 * state machine (enter/exit/reopen/reduced-motion/breakpoint/
 * backdrop) with the security force-close exception.
 */
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThreadDto } from '@kanso-relay/shared';
import {
  formatDayLabel, formatThreadTime,
} from '@/lib/format';
import type {
  ConversationDataAdapter, WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { ConversationWorkspace } from './conversation-workspace';
import { RailSlideover, useRailSlideover } from './right-rail';
import {
  MobileBottomNav, bottomNavDestinations,
} from '@/components/layout/mobile-bottom-nav';
import { filterThreadsByQuery } from './workspace-mode-state';

afterEach(() => { vi.unstubAllGlobals(); });

/** matchMedia stub: mobile modal viewport, optional reduced motion,
 *  with change listeners so breakpoint crossings can be fired. */
function stubViewport(opts: { reduced?: boolean } = {}) {
  const state = { modal: true };
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('prefers-reduced-motion')
      ? !!opts.reduced
      : query.includes('max-width: 1279px') ? state.modal : false,
    media: query,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) =>
      listeners.delete(fn),
  }));
  return {
    crossToDesktop() {
      state.modal = false;
      act(() => listeners.forEach((fn) => fn()));
    },
    crossToMobile() {
      state.modal = true;
      act(() => listeners.forEach((fn) => fn()));
    },
  };
}

function Harness({ resetKey = 'a' }: { resetKey?: string }) {
  const rail = useRailSlideover([resetKey]);
  const [tab, setTab] = useState<'info' | 'documents' | 'activity'>('info');
  return (
    <div>
      <button type="button" onClick={rail.openRail}>Mở chi tiết</button>
      <button type="button">Ngoài panel</button>
      <button type="button" onClick={rail.forceClose}>Mất quyền</button>
      <RailSlideover rail={rail} tab={tab} onTabChange={setTab}>
        <p>Nội dung cột phải</p>
      </RailSlideover>
    </div>
  );
}
const panel = () =>
  document.querySelector('[data-rail-panel]') as HTMLElement;

describe('M2 slide-over animation state machine', () => {
  it('slides in, traps focus/inert, slides out, restores focus', async () => {
    stubViewport();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Mở chi tiết' });
    opener.focus();
    fireEvent.click(opener);
    expect(panel().dataset.phase).toBe('entering');
    expect(panel().className).toContain('translate-x-full');
    const dialog = await screen.findByRole('dialog',
      { name: 'Chi tiết hội thoại' });
    expect(dialog).toBe(panel());
    expect(screen.getByRole('heading', { name: 'Chi tiết hội thoại' }))
      .toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('button',
      { name: 'Đóng chi tiết hội thoại' }));
    expect(screen.getByRole('button', { name: 'Ngoài panel' })
      .hasAttribute('inert')).toBe(true);
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    expect(panel().className).toContain('translate-x-0');
    expect(document.querySelector('[data-rail-backdrop]')?.className)
      .toContain('opacity-100');
    fireEvent.click(screen.getByRole('button',
      { name: 'Đóng chi tiết hội thoại' }));
    // Exit animation runs before unmount/inert removal/focus return.
    expect(panel().dataset.phase).toBe('exiting');
    expect(panel().className).toContain('pointer-events-none');
    expect(screen.queryByRole('dialog')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Ngoài panel' })
      .hasAttribute('inert')).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('reopening during exiting cancels the exit', async () => {
    stubViewport();
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết' }));
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel().dataset.phase).toBe('exiting');
    fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết' }));
    expect(panel().dataset.phase).toBe('entering');
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    expect(screen.getByText('Nội dung cột phải')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Chi tiết hội thoại' }))
      .toBeInTheDocument();
  });

  it('backdrop click closes normally', async () => {
    stubViewport();
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết' }));
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    fireEvent.click(document.querySelector('[data-rail-backdrop]')!);
    expect(panel().dataset.phase).toBe('exiting');
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('reduced motion: immediate open/close, focus still restored', async () => {
    stubViewport({ reduced: true });
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Mở chi tiết' });
    opener.focus();
    fireEvent.click(opener);
    expect(panel().dataset.phase).toBe('open');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel().dataset.phase).toBe('closed');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('forceClose during exiting: immediate, no stale focus restore', async () => {
    stubViewport();
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Mở chi tiết' });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel().dataset.phase).toBe('exiting');
    fireEvent.click(screen.getByRole('button', { name: 'Mất quyền' }));
    expect(panel().dataset.phase).toBe('closed');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ngoài panel' })
      .hasAttribute('inert')).toBe(false);
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    expect(document.activeElement).not.toBe(opener);
    expect(panel().dataset.phase).toBe('closed');
  });

  it('context change (reset deps) force-closes without animation', async () => {
    stubViewport();
    const { rerender } = render(<Harness resetKey="thread-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết' }));
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    rerender(<Harness resetKey="thread-2" />);
    expect(panel().dataset.phase).toBe('closed');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('breakpoint crossing mid-exit lands in the static column', async () => {
    const viewport = stubViewport();
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở chi tiết' }));
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    fireEvent.click(screen.getByRole('tab', { name: 'File' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel().dataset.phase).toBe('exiting');
    viewport.crossToDesktop();
    expect(panel().dataset.phase).toBe('open');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ngoài panel' })
      .hasAttribute('inert')).toBe(false);
    // Selected tab survives the crossing.
    expect(screen.getByRole('tab', { name: 'File' }))
      .toHaveAttribute('aria-selected', 'true');
    viewport.crossToMobile();
    expect(screen.getByRole('dialog', { name: 'Chi tiết hội thoại' }))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ngoài panel' })
      .hasAttribute('inert')).toBe(true);
  });

  it('unmount removes inert and never restores focus', async () => {
    stubViewport();
    const { unmount } = render(
      <div>
        <button type="button">Bên ngoài</button>
        <Harness />
      </div>);
    const opener = screen.getByRole('button', { name: 'Mở chi tiết' });
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(panel().dataset.phase).toBe('open'));
    const outside = screen.getByRole('button', { name: 'Bên ngoài' });
    expect(outside.hasAttribute('inert')).toBe(true);
    unmount();
    expect(outside.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).not.toBe(opener);
  });
});

describe('S1 bottom menu four destinations', () => {
  it('Dashboard placeholder, real Messenger/Monitor/Danh bạ, safe-area', () => {
    render(<MobileBottomNav activeRoute="monitor"
      destinations={bottomNavDestinations({
        messages: 'messages', monitor: 'monitor', directory: 'directory',
      })}
      onNavigate={() => undefined} />);
    const nav = screen.getByRole('navigation', { name: 'Chính' });
    expect(Array.from(nav.querySelectorAll('button'))
      .map((b) => b.getAttribute('aria-label')))
      .toEqual(['Dashboard', 'Messenger', 'Monitor',
        'Danh bạ']);
    expect(nav.className).toContain(
      'bottom-[calc(12px+env(safe-area-inset-bottom))]');
    expect(screen.getByRole('button', { name: 'Monitor' }))
      .toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Setting/ }))
      .not.toBeInTheDocument();
  });
});

describe('M1 search + time formatting', () => {
  it('loaded-scope filter matches member names, diacritic-free', () => {
    const threads = [
      { id: '1', members: [{ n: 'Trần Lập' }] },
      { id: '2', members: [{ n: 'Peter' }] },
    ];
    const names = (t: typeof threads[number]) => t.members.map((m) => m.n);
    expect(filterThreadsByQuery(threads, 'tran lap', names)
      .map((t) => t.id)).toEqual(['1']);
    expect(filterThreadsByQuery(threads, 'nội dung tin', names))
      .toEqual([]);
    expect(filterThreadsByQuery(threads, '  ', names)).toHaveLength(2);
  });

  it('thread time: HH:mm today, Hôm qua, date — never seconds', () => {
    const now = new Date(2026, 11, 23, 12, 0);
    expect(formatThreadTime(new Date(2026, 11, 23, 9, 5).toISOString(), now))
      .toBe('09:05');
    expect(formatThreadTime(new Date(2026, 11, 22, 9, 5).toISOString(), now))
      .toBe('Hôm qua');
    expect(formatThreadTime(new Date(2026, 11, 18, 9, 5).toISOString(), now))
      .toBe('18/12');
    expect(formatDayLabel(new Date(2026, 11, 23, 9, 5).toISOString(), now))
      .toBe('Hôm nay');
  });
});

const member = (agentId: string, name: string) => ({
  id: `m-${agentId}`, threadId: 't1',
  principal: {
    kind: 'agent' as const, id: agentId, agentId, userId: null,
    handle: `muse-${name.toLowerCase()}`, displayName: name,
    title: null,
  },
  agentId, agentHandle: `muse-${name.toLowerCase()}`, userId: null,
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
const group: ThreadDto = {
  ...dm, id: 't2', kind: 'group',
  members: [...dm.members, member('a3', 'Ethan')],
  updatedAt: '2026-12-21T01:00:00Z',
};
const caps: WorkspaceCapabilities = {
  transport: 'human-cookie', canMessages: true, canMonitor: true,
  monitorScope: 'agent-agent-default', activity: true,
  searchMetadata: false, searchNavigation: false, directory: false,
  presence: false, unread: false, notifications: false,
  observerManagement: true, canSendMessage: false,
  canCreateConversation: false, readOnly: true,
};

describe('M1 workspace search UI', () => {
  it('search filters loaded list with scope label; tabs segmented', async () => {
    const adapter: ConversationDataAdapter = {
      capabilities: vi.fn(async () => caps),
      listThreads: vi.fn(async (_mode, q) => ({
        data: q.kind === 'group' ? [group]
          : q.kind === 'dm' ? [dm] : [dm, group],
        total: 2, limit: q.limit, offset: q.offset,
      })),
      getConversation: vi.fn(async () => ({
        thread: dm, mode: 'monitor' as const,
        messages: { data: [], total: 0, limit: 50, offset: 0 },
      })),
      downloadAsset: vi.fn(async () => new Blob(['x'])),
      listActivity: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    };
    render(<ConversationWorkspace adapter={adapter} mode="monitor"
      identityKey="id-1" selfName="Owner" selfRole="Owner" />);
    // Search scope is a tooltip inside the field's trailing
    // edge, not a standing note under it or a button beside
    // it, so the field spans the full column width
    // (Owner 2026-12-26).
    expect(screen.queryByText(
      /Tìm theo tên\/thành viên trong danh sách đã tải/))
      .not.toBeInTheDocument();
    const scopeButton = await screen.findByRole('button',
      { name: 'Phạm vi tìm hội thoại' });
    fireEvent.focus(scopeButton);
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'Tìm theo tên/thành viên trong danh sách đã tải — không tìm nội dung tin nhắn.');
    const search = screen.getByLabelText(
      'Tìm hội thoại theo tên hoặc thành viên');
    expect(search).toHaveAttribute('placeholder', 'Tìm hội thoại, agent...');
    expect(search.parentElement).toContainElement(scopeButton);
    expect(search.className)
      .toContain('pr-[calc(2.25rem+var(--space-2))]');
    // Segmented kind tabs with roving selection.
    expect(screen.getByRole('tab', { name: 'Tất cả' }))
      .toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Trực tiếp' }))
      .toBeInTheDocument();
    const list = within(screen.getAllByRole('list')[0]);
    // Handle search works even though the label is a display name.
    fireEvent.change(search, { target: { value: 'muse-ethan' } });
    // While typing, clear appears left of the in-field scope
    // tooltip instead of overlapping it; both stay reachable.
    const clear = screen.getByRole('button', { name: 'Xoá tìm kiếm' });
    expect(search.parentElement).toContainElement(clear);
    expect(search.parentElement).toContainElement(scopeButton);
    expect(clear.className)
      .toContain('right-[calc(2.25rem+var(--space-2))]');
    await waitFor(() =>
      expect(list.queryByText('Hanah, Peter')).not.toBeInTheDocument());
    expect(list.getByText('Hanah, Peter, Ethan')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'không có ai' } });
    expect(await screen.findByText('Không tìm thấy hội thoại phù hợp.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hiện tất cả hội thoại' }));
    expect(await list.findByText('Hanah, Peter')).toBeInTheDocument();
    // No fake preview/presence/unread on the cookie entry.
    expect(screen.queryByLabelText(/tin chưa đọc/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Đang hoạt động|Đã xem/)).not.toBeInTheDocument();
  });

  it('search query does not resurrect after a mode round-trip', async () => {
    const adapter: ConversationDataAdapter = {
      capabilities: vi.fn(async () => caps),
      listThreads: vi.fn(async (_mode, q) => ({
        data: [dm, group], total: 2, limit: q.limit, offset: q.offset,
      })),
      getConversation: vi.fn(async () => ({
        thread: dm, mode: 'monitor' as const,
        messages: { data: [], total: 0, limit: 50, offset: 0 },
      })),
      downloadAsset: vi.fn(async () => new Blob(['x'])),
      listActivity: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    };
    const view = (mode: 'monitor' | 'messages') => (
      <ConversationWorkspace adapter={adapter} mode={mode}
        identityKey="id-1" selfName="Owner" selfRole="Owner" />
    );
    const { rerender } = render(view('monitor'));
    const search = await screen.findByLabelText(
      'Tìm hội thoại theo tên hoặc thành viên');
    fireEvent.change(search, { target: { value: 'muse-ethan' } });
    expect(search).toHaveValue('muse-ethan');
    rerender(view('messages'));
    expect(screen.getByLabelText(
      'Tìm hội thoại theo tên hoặc thành viên')).toHaveValue('');
    rerender(view('monitor'));
    expect(screen.getByLabelText(
      'Tìm hội thoại theo tên hoặc thành viên')).toHaveValue('');
  });
});
