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

    expect((await screen.findAllByText('No threads yet.')).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Messages' })[0]).toHaveAttribute('aria-current', 'page');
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
    expect(await screen.findByText('No conversations are shared with you.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Monitor' })[0]).toHaveAttribute('aria-current', 'page');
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

  it('navigates between Messages and Directory and back without losing list', async () => {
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

    expect((await screen.findAllByText('No threads yet.')).length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Monitor' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Messages' })[0]);
    expect(screen.getAllByText('No threads yet.').length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole('button', { name: 'Directory' })[0]);
    expect(await screen.findByRole('heading', { name: 'Directory' })).toBeInTheDocument();
  });
});
