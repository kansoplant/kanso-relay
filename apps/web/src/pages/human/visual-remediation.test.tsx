/**
 * Visual remediation V4 QA (simulated data): canonical
 * Messenger/Monitor URLs, deep-link/Back-Forward, unauthorised
 * thread safe-state, capability-gated mobile nav, keyboard tabs,
 * slide-over Escape/focus, transport-only Activity labels.
 */
import {
  act, configure, fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThreadDto } from '@kanso-relay/shared';
import { HumanAuthProvider } from '@/lib/human-auth';
import type {
  HumanRoutingCapabilityDto, IdentityCapabilitiesDto,
} from '@/lib/human-session-api';
import { HumanSessionApi } from '@/lib/human-session-api';
import { ApiError } from '@/lib/api';
import { ACTIVITY_LABEL } from '@/components/shared/conversation-rail';
import { HumanWorkspace } from './HumanWorkspace';

// This file renders the full HumanWorkspace, so its first paint is
// the heaviest in the suite: under CI parallel load the deep-link
// findByText exceeded the shared 5s asyncUtilTimeout (5095ms,
// PR #85) while passing in ~0.3s locally, later exceeded 10s on
// PR #94 (CI run 51872167303), and exceeded even 20s on PR #126
// (CI run 52884947179, 'Nội dung t2' not found while the shell had
// rendered; the file passes 9/9 locally). The load side is now
// addressed in vitest.config.ts (CI maxWorkers cap) instead of
// raising this timeout again. Give findBy/waitFor in this file
// 20s, and the tests 60s so several sequential waits cannot be
// killed by the shared 15s testTimeout mid-wait. Assertions are
// unchanged; a real failure still fails, just later.
const ASYNC_TIMEOUT_MS = 20_000;
configure({ asyncUtilTimeout: ASYNC_TIMEOUT_MS });
vi.setConfig({ testTimeout: 60_000 });

vi.mock('@/lib/identity-api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/identity-api')>();
  return {
    ...original,
    publicIdentityApi: () => ({
      listMembers: vi.fn(async () => ({
        members: [], currentRole: 'owner', organizationName: 'KANSO',
      })),
      listInvites: vi.fn(async () => []),
      listThreadViewers: vi.fn(async () => ({
        viewers: [], canManageViewers: false,
      })),
    }),
  };
});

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
    landing: 'monitor', canMessages: true, canSendMessage: true, canMonitor: true,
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
const thread = (id: string, name: string): ThreadDto => ({
  id, kind: 'dm', createdByAgentId: 'a1',
  createdBy: member('a1', 'Hanah').principal,
  hasHumanParticipant: false,
  members: [member('a1', 'Hanah'), member('a2', name)],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
});
const threads = [thread('t1', 'Peter'), thread('t2', 'Ethan')];

function fakeApi(
  route: HumanRoutingCapabilityDto,
  overrides: Record<string, unknown> = {},
) {
  return Object.assign(new HumanSessionApi(), {
    capabilities: vi.fn(async () => CAPS),
    routing: vi.fn(async () => route),
    signOut: vi.fn(async () => undefined),
    listHumanThreads: vi.fn(async () => ({
      data: threads, total: threads.length, limit: 50, offset: 0,
    })),
    getHumanConversation: vi.fn(async (_mode: string, id: string) => ({
      thread: threads.find((t) => t.id === id) ?? threads[0],
      mode: 'monitor',
      messages: {
        data: [{
          id: `msg-${id}`, threadId: id,
          sender: member('a2', 'Peter').principal,
          senderAgentId: 'a2', senderHandle: 'peter',
          senderUserId: null, status: 'acked', contentSizeBytes: 5,
          contentFormat: 'canonical_v1', contentSchemaVersion: 1,
          correlationId: null, replyToMessageId: null,
          createdAt: '2026-12-21T01:00:00Z', ackedAt: null,
          expiresAt: '2026-12-28T00:00:00Z',
          parts: [{ type: 'text', text: `Nội dung ${id}` }],
        }],
        total: 1, limit: 50, offset: 0,
      },
    })),
    listHumanActivity: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
    ...overrides,
  }) as HumanSessionApi;
}

function stubViewport(mobile: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('max-width') ? mobile : !mobile,
    media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as unknown as typeof window.matchMedia;
}

function renderWorkspace(api: HumanSessionApi) {
  return render(
    <HumanAuthProvider api={api}><HumanWorkspace /></HumanAuthProvider>);
}

beforeEach(() => stubViewport(false));
afterEach(() => window.history.replaceState(null, '', '/'));

describe('canonical Monitor/Messenger URLs', () => {
  it('deep-link /monitor/t2 opens that thread and keeps the URL', async () => {
    window.history.replaceState(null, '', '/monitor/t2');
    renderWorkspace(fakeApi(routing()));
    expect(await screen.findByText('Nội dung t2')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor/t2');
    expect(screen.getByRole('heading', { name: 'Monitor' }))
      .toBeInTheDocument();
  });

  it('selecting a thread pushes URL; Back/Forward restore threads', async () => {
    window.history.replaceState(null, '', '/monitor');
    renderWorkspace(fakeApi(routing()));
    // Desktop auto-opens first thread via replace (canonical).
    expect(await screen.findByText('Nội dung t1')).toBeInTheDocument();
    await waitFor(() =>
      expect(window.location.pathname).toBe('/monitor/t1'));
    const items = screen.getAllByRole('list')[0]
      .querySelectorAll('button');
    fireEvent.click(items[1]);
    expect(await screen.findByText('Nội dung t2')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor/t2');

    await act(async () => { window.history.back(); });
    expect(await screen.findByText('Nội dung t1')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor/t1');
    await act(async () => { window.history.forward(); });
    expect(await screen.findByText('Nội dung t2')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor/t2');
  });

  it('unauthorised thread: safe state, URL replaced, no content', async () => {
    window.history.replaceState(null, '', '/monitor/secret-thread');
    const api = fakeApi(routing(), {
      getHumanConversation: vi.fn(async () => {
        throw new ApiError('NOT_FOUND', 404, 'not found');
      }),
    });
    renderWorkspace(api);
    expect(await screen.findByText(/không còn khả dụng/))
      .toBeInTheDocument();
    await waitFor(() =>
      expect(window.location.pathname).toBe('/monitor'));
    expect(screen.queryByText(/Nội dung/)).not.toBeInTheDocument();
    expect(screen.queryByText('secret-thread')).not.toBeInTheDocument();
  });

  it('mode without capability redirects to landing root', async () => {
    window.history.replaceState(null, '', '/monitor/t1');
    renderWorkspace(fakeApi(routing({
      role: 'participant', landing: 'messages',
      canMonitor: false, monitorScope: 'none',
    })));
    expect(await screen.findByRole('heading', { name: 'Messenger' },
      { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    // Desktop auto-opens the first Messenger thread (replace);
    // the forbidden Monitor thread never appears in the URL.
    expect(window.location.pathname).toMatch(/^\/messenger(\/t1)?$/);
  });

  it('root canonicalises to landing; /messages API prefix is not a screen', async () => {
    window.history.replaceState(null, '', '/');
    renderWorkspace(fakeApi(routing()));
    expect(await screen.findByRole('heading', { name: 'Monitor' },
      { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    await waitFor(() =>
      expect(window.location.pathname).toMatch(/^\/monitor(\/t1)?$/));
  });
});

describe('mobile capability nav + list-first', () => {
  it('no auto-open; four bottom tabs, Dashboard/Danh bạ placeholders', async () => {
    stubViewport(true);
    window.history.replaceState(null, '', '/monitor');
    renderWorkspace(fakeApi(routing({
      role: 'participant', landing: 'messages',
      canMonitor: true, monitorScope: 'granted',
    })));
    expect(await screen.findByRole('heading', { name: 'Monitor' }))
      .toBeInTheDocument();
    // List-first: no thread auto-opened on mobile.
    expect(screen.queryByText(/Nội dung/)).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor');
    for (const name of ['Dashboard',
      'Danh bạ']) {
      expect(screen.getByRole('button', { name }))
        .not.toHaveAttribute('aria-disabled');
    }
    expect(screen.queryByRole('button', { name: 'Cài đặt' }))
      .not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Messenger' }).length)
      .toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Monitor' }).length)
      .toBeGreaterThan(0);
    // Opening a thread from the list pushes its canonical URL.
    const items = screen.getAllByRole('list')[0]
      .querySelectorAll('button');
    fireEvent.click(items[0]);
    expect(await screen.findByText('Nội dung t1')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/monitor/t1');
  });
});

describe('keyboard + slide-over accessibility', () => {
  it('arrow keys move FilterTabs and right-rail tabs', async () => {
    window.history.replaceState(null, '', '/monitor/t1');
    renderWorkspace(fakeApi(routing()));
    expect(await screen.findByText('Nội dung t1')).toBeInTheDocument();
    const all = screen.getByRole('tab', { name: 'Tất cả' });
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Trực tiếp' }))
      .toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement)
      .toBe(screen.getByRole('tab', { name: 'Trực tiếp' }));

    const info = screen.getByRole('tab', { name: 'Thông tin' });
    info.focus();
    fireEvent.keyDown(info, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'File' }))
      .toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText(/File trong tối đa 50 tin đã tải/))
      .toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('tab', { name: 'File' }),
      { key: 'End' });
    expect(screen.getByRole('tab', { name: 'Hoạt động' }))
      .toHaveAttribute('aria-selected', 'true');
  });

  it('slide-over opens as dialog, Escape closes and returns focus', async () => {
    stubViewport(true);
    window.history.replaceState(null, '', '/monitor');
    renderWorkspace(fakeApi(routing()));
    const items = (await screen.findAllByRole('list'))[0]
      .querySelectorAll('button');
    fireEvent.click(items[0]);
    expect(await screen.findByText('Nội dung t1')).toBeInTheDocument();
    const opener = screen.getByRole('button',
      { name: 'Chi tiết hội thoại' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog',
      { name: 'Chi tiết hội thoại' });
    expect(dialog).toBeInTheDocument();
    expect(document.activeElement)
      .toBe(screen.getByRole('button', { name: 'Đóng chi tiết hội thoại' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

describe('Activity labels are transport-only', () => {
  it('no read/work/completion semantics in any label', () => {
    const labels = Object.values(ACTIVITY_LABEL).join(' | ');
    expect(labels).not.toMatch(
      /nhận việc|đang xử lý|hoàn thành|đã đọc|đã xem|checkpoint/i);
    expect(ACTIVITY_LABEL['message.acked'])
      .toBe('Đã xác nhận truyền tin (ACK)');
  });
});
