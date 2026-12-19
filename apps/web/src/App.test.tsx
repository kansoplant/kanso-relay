import { fireEvent, render, screen, within } from '@testing-library/react';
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

  it('wires the Monitor observer UI at runtime for a viewer session', async () => {
    sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, 'kv_viewer');
    const thread = {
      id: 't1', kind: 'dm', createdByAgentId: 'a1',
      members: [
        { threadId: 't1', agentId: 'a1', agentHandle: 'muse-hanah', agentDisplayName: 'Hanah', joinedAt: '2026-12-19T00:00:00.000Z' },
        { threadId: 't1', agentId: 'a2', agentHandle: 'muse-peter', agentDisplayName: 'Peter', joinedAt: '2026-12-19T00:00:00.000Z' },
      ],
      createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z',
    };
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe({ scope: 'viewer', handle: 'owner-monitor-viewer' }) };
      if (url.includes('/identity/threads/t1/viewers')) {
        return { status: 200, body: { canManageViewers: true, viewers: [{
          id: 'g1', userId: 'u2', threadId: 't1', threadTitle: 'Hanah, Peter',
          threadKind: 'dm', grantedByUserId: 'u1', reason: 'Quan sát vận hành',
          expiresAt: '2027-01-01T00:00:00.000Z', revokedAt: null,
          createdAt: '2026-12-19T00:00:00.000Z', active: true,
          email: 'mon@example.com', displayName: 'Monitor Two', role: 'monitor',
        }] } };
      }
      if (url.includes('/identity/members')) {
        return { status: 200, body: { currentRole: 'owner', members: [
          { userId: 'u1', email: 'owner@example.com', displayName: 'Owner One', role: 'owner', status: 'active', providers: [], totpVerified: true, memberSince: '2026-12-01T00:00:00.000Z', isSelf: true },
          { userId: 'u3', email: 'three@example.com', displayName: 'Participant Three', role: 'participant', status: 'active', providers: [], totpVerified: false, memberSince: '2026-12-03T00:00:00.000Z', isSelf: false },
        ] } };
      }
      if (url.includes('/viewer/monitor/t1/messages')) {
        return { status: 200, body: { thread, mode: 'monitor', messages: {
          data: [{ id: 'm1', threadId: 't1', senderAgentId: 'a1', senderHandle: 'muse-hanah', senderDisplayName: 'Hanah', status: 'delivered', contentSizeBytes: 5, contentFormat: 'text', contentSchemaVersion: 1, correlationId: null, replyToMessageId: null, createdAt: '2026-12-19T01:00:00.000Z', ackedAt: null, expiresAt: '2027-01-01T00:00:00.000Z', parts: [{ type: 'text', text: 'hello' }] }],
          total: 1, limit: 50, offset: 0 } } };
      }
      if (url.includes('/viewer/monitor')) return { status: 200, body: { data: [thread], total: 1, limit: 50, offset: 0 } };
      if (url.includes('/notifications')) return { status: 200, body: { data: [], total: 0, unreadCount: 0, limit: 200, offset: 0 } };
      return null;
    });
    render(<App />);

    // People button (header icon, title attr) + panel button appear
    // only once canManageViewers loads from /identity/threads/:id/viewers.
    const addButtons = await screen.findAllByRole('button', { name: 'Thêm người quan sát' });
    const people = addButtons.find((b) => b.getAttribute('title') === 'Thêm người quan sát');
    expect(people).toBeDefined();
    expect(addButtons.length).toBeGreaterThan(1);
    expect(screen.getByText(/Người quan sát · Monitor \(1\)/)).toBeInTheDocument();
    expect(screen.getByText('Monitor Two')).toBeInTheDocument();

    fireEvent.click(people!);
    const dialog = await screen.findByRole('dialog', { name: 'Thêm người quan sát' });
    expect(await within(dialog).findByText('Participant Three')).toBeInTheDocument();
    expect(within(dialog).getByText(/three@example\.com/)).toBeInTheDocument();
  });

  // Regression: a kv_ viewer has no identity cookie session, so the
  // Monitor viewers call 401/403s. That must not log the viewer out
  // (the identity client is cookie-only, with no onUnauthorized).
  it.each([401, 403])(
    'keeps a viewer on Monitor when the identity viewers call returns %s',
    async (status) => {
      sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, 'kv_viewer');
      const thread = {
        id: 't1', kind: 'dm', createdByAgentId: 'a1',
        members: [
          { threadId: 't1', agentId: 'a1', agentHandle: 'muse-hanah', agentDisplayName: 'Hanah', joinedAt: '2026-12-19T00:00:00.000Z' },
          { threadId: 't1', agentId: 'a2', agentHandle: 'muse-peter', agentDisplayName: 'Peter', joinedAt: '2026-12-19T00:00:00.000Z' },
        ],
        createdAt: '2026-12-19T00:00:00.000Z', updatedAt: '2026-12-19T01:00:00.000Z',
      };
      const identityInits: Array<RequestInit | undefined> = [];
      installFetchMock((url, init) => {
        if (url.endsWith('/me')) return { status: 200, body: adminMe({ scope: 'viewer', handle: 'owner-monitor-viewer' }) };
        if (url.includes('/identity/threads/t1/viewers')) {
          identityInits.push(init);
          return { status, body: { error: { code: status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN', message: 'identity session required' } } };
        }
        if (url.includes('/viewer/monitor/t1/messages')) {
          return { status: 200, body: { thread, mode: 'monitor', messages: {
            data: [{ id: 'm1', threadId: 't1', senderAgentId: 'a1', senderHandle: 'muse-hanah', senderDisplayName: 'Hanah', status: 'delivered', contentSizeBytes: 5, contentFormat: 'text', contentSchemaVersion: 1, correlationId: null, replyToMessageId: null, createdAt: '2026-12-19T01:00:00.000Z', ackedAt: null, expiresAt: '2027-01-01T00:00:00.000Z', parts: [{ type: 'text', text: 'hello' }] }],
            total: 1, limit: 50, offset: 0 } } };
        }
        if (url.includes('/viewer/monitor')) return { status: 200, body: { data: [thread], total: 1, limit: 50, offset: 0 } };
        if (url.includes('/notifications')) return { status: 200, body: { data: [], total: 0, unreadCount: 0, limit: 200, offset: 0 } };
        return null;
      });
      render(<App />);

      // The identity call ran and failed (panel shows its error)…
      expect(await screen.findByText('identity session required')).toBeInTheDocument();
      // …but the viewer session survives on Monitor.
      expect(screen.getByText('hello')).toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: 'Monitor' })[0]).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByLabelText('Token đăng nhập')).not.toBeInTheDocument();
      expect(sessionStorage.getItem(VIEWER_TOKEN_STORAGE_KEY)).toBe('kv_viewer');
      // Cookie-only: credentials sent, kv_ token never sent to identity.
      expect(identityInits.length).toBeGreaterThan(0);
      for (const init of identityInits) {
        expect(init?.credentials).toBe('include');
        expect(new Headers(init?.headers).get('Authorization')).toBeNull();
      }
    },
  );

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
