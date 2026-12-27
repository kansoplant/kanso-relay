import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { ADMIN_TOKEN_STORAGE_KEY, VIEWER_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { adminMe, installFetchMock } from '@/test/fetch-mock';

describe('App', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the login screen when there is no stored token', async () => {
    installFetchMock(() => null);
    render(<App />);

    expect(await screen.findByLabelText('Token đăng nhập')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Đăng nhập' })).toBeInTheDocument();
  });

  it('opens the dashboard when a stored admin token is still valid', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe() };
      if (url.endsWith('/health')) {
        return {
          status: 200,
          body: {
            status: 'ok',
            version: '0.2.0',
            uptimeSeconds: 60,
            database: 'ok',
            timestamp: '2026-12-08T09:00:00.000Z',
          },
        };
      }
      if (url.includes('/admin/threads')) {
        return { status: 200, body: { data: [], total: 0, limit: 50, offset: 0 } };
      }
      if (url.includes('/directory')) return { status: 200, body: [] };
      if (url.includes('/admin/agents')) {
        return { status: 200, body: { data: [], total: 0, limit: 1, offset: 0 } };
      }
      if (url.endsWith('/admin/queues')) {
        return { status: 200, body: { totalPending: 0, totalClaimed: 0, totalDeadLetter: 0, byAgent: [] } };
      }
      if (url.includes('/admin/audit-logs')) {
        return { status: 200, body: { data: [], total: 0, limit: 10, offset: 0 } };
      }
      return null;
    });
    render(<App />);

    expect((await screen.findAllByText('Chưa có hội thoại nào.')).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Messenger' })[0]).toHaveAttribute('aria-current', 'page');
  });


  it('lands a stored viewer token on Monitor', async () => {
    sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, 'kv_viewer');
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe({ scope: 'viewer', handle: 'owner-monitor-viewer' }) };
      if (url.includes('/viewer/monitor')) return { status: 200, body: { data: [], total: 0, limit: 50, offset: 0 } };
      if (url.includes('/notifications')) return { status: 200, body: { data: [], total: 0, unreadCount: 0, limit: 200, offset: 0 } };
      return null;
    });
    render(<App />);
    expect(await screen.findByText(/Chưa có hội thoại nào được chia sẻ/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Monitor' })[0]).toHaveAttribute('aria-current', 'page');
    // kv_ capability nav: canonical /monitor, no dead Settings tab,
    // notifications capability kept.
    expect(window.location.pathname).toBe('/monitor');
    expect(screen.queryByRole('button', { name: 'Cài đặt' }))
      .not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Thông báo' }).length)
      .toBeGreaterThan(0);
  });

  // UI parity single-credential contract: a kv_ viewer session
  // never fires an identity (cookie) request and never shows
  // observer management, even if the browser holds a human
  // cookie. Observer management is human Owner UI only.
  it('viewer session has no observer UI and makes no identity call', async () => {
    sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, 'kv_viewer');
    const thread = {
      id: 't1', kind: 'dm', createdByAgentId: 'a1',
      members: [
        { id: 'tm1', threadId: 't1', agentId: 'a1', agentHandle: 'muse-hanah', agentDisplayName: 'Hanah', joinedAt: '2026-12-19T00:00:00.000Z' },
        { id: 'tm2', threadId: 't1', agentId: 'a2', agentHandle: 'muse-peter', agentDisplayName: 'Peter', joinedAt: '2026-12-19T00:00:00.000Z' },
      ],
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z',
    };
    const identityUrls: string[] = [];
    installFetchMock((url) => {
      if (url.includes('/identity/')) identityUrls.push(url);
      if (url.endsWith('/me')) return { status: 200, body: adminMe({ scope: 'viewer', handle: 'owner-monitor-viewer' }) };
      if (url.includes('/viewer/monitor/t1/messages')) {
        return { status: 200, body: { thread, mode: 'monitor', messages: {
          data: [{ id: 'm1', threadId: 't1', sender: { kind: 'agent', id: 'a1', agentId: 'a1', userId: null, handle: 'muse-hanah', displayName: 'Hanah', title: null }, senderAgentId: 'a1', senderHandle: 'muse-hanah', senderUserId: null, senderDisplayName: 'Hanah', status: 'delivered', contentSizeBytes: 5, contentFormat: 'canonical_v1', contentSchemaVersion: 1, correlationId: null, replyToMessageId: null, createdAt: '2026-12-19T01:00:00.000Z', ackedAt: null, expiresAt: '2027-01-01T00:00:00.000Z', parts: [{ type: 'text', text: 'hello' }] }],
          total: 1, limit: 50, offset: 0 } } };
      }
      if (url.includes('/viewer/monitor')) return { status: 200, body: { data: [thread], total: 1, limit: 50, offset: 0 } };
      if (url.includes('/notifications')) return { status: 200, body: { data: [], total: 0, unreadCount: 0, limit: 200, offset: 0 } };
      return null;
    });
    render(<App />);
    expect(await screen.findByText('hello')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Trực tiếp' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Hoạt động' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thêm người quan sát' }))
      .not.toBeInTheDocument();
    expect(identityUrls.filter((u) => u.includes('/viewers'))).toEqual([]);
    expect(sessionStorage.getItem(VIEWER_TOKEN_STORAGE_KEY)).toBe('kv_viewer');
  });

  it('returns to the login screen when the stored token was revoked', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_revoked');
    installFetchMock((url) => {
      if (url.endsWith('/me')) {
        return { status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'revoked' } } };
      }
      return null;
    });
    render(<App />);

    expect(await screen.findByLabelText('Token đăng nhập')).toBeInTheDocument();
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('navigates between Messenger and Directory and back without losing list', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe() };
      if (url.endsWith('/health')) {
        return {
          status: 200,
          body: {
            status: 'ok',
            version: '0.2.0',
            uptimeSeconds: 60,
            database: 'ok',
            timestamp: '2026-12-08T09:00:00.000Z',
          },
        };
      }
      if (url.includes('/admin/threads')) {
        return { status: 200, body: { data: [], total: 0, limit: 50, offset: 0 } };
      }
      if (url.includes('/directory')) return { status: 200, body: [] };
      if (url.includes('/admin/agents')) {
        return { status: 200, body: { data: [], total: 0, limit: 10, offset: 0 } };
      }
      if (url.endsWith('/admin/queues')) {
        return { status: 200, body: { totalPending: 0, totalClaimed: 0, totalDeadLetter: 0, byAgent: [] } };
      }
      if (url.includes('/admin/audit-logs')) {
        return { status: 200, body: { data: [], total: 0, limit: 10, offset: 0 } };
      }
      return null;
    });
    render(<App />);

    expect((await screen.findAllByText('Chưa có hội thoại nào.')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Monitor' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Messenger' })[0]);
    expect(screen.getAllByText('Chưa có hội thoại nào.').length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Danh bạ' })[0]);
    expect(await screen.findByRole('heading', { name: 'Danh bạ' })).toBeInTheDocument();
  });
});
