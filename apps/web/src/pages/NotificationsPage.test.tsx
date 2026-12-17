import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AuthProvider, ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { adminMe, installFetchMock } from '@/test/fetch-mock';
import { NotificationsPage } from './NotificationsPage';
const rows = [
 { id:'message.queued:m1', eventType:'message.queued', category:'monitor', actorId:'p', actorName:'Peter', threadId:'thread-123456', objectId:'m1', occurredAt:'2026-12-17T01:00:00Z', readAt:null },
 { id:'grant.revoked:g1', eventType:'grant.revoked', category:'monitor', actorId:'o', actorName:'Owner', threadId:'thread-123456', objectId:'g1', occurredAt:'2026-12-17T02:00:00Z', readAt:null }];
describe('NotificationsPage', () => {
 afterEach(() => vi.unstubAllGlobals());
 it('shows Relay events/unread, marks read, revoked grant does not open content', async () => {
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin'); const opened = vi.fn(); const counts: number[] = [];
  installFetchMock((url, init) => url.endsWith('/me') ? { status:200, body:adminMe() }
    : url.includes('/notifications/read-all') ? { status:201, body:{ marked:2, unreadCount:0 } }
    : url.includes('/read') && init?.method === 'POST' ? { status:201, body:{ id:'x', readAt:'2026-12-17T03:00:00Z' } }
    : url.includes('/notifications') ? { status:200, body:{ data:rows, total:2, unreadCount:2, limit:50, offset:0 } } : null);
  render(<AuthProvider><NotificationsPage onOpen={opened} onUnreadChange={(n) => counts.push(n)} /></AuthProvider>);
  expect(await screen.findByText('message.queued · Peter')).toBeTruthy();
  expect(screen.getByText(/2 chưa đọc/)).toBeTruthy();
  fireEvent.click(screen.getByText('grant.revoked · Owner'));
  expect(await screen.findByText(/Quyền Monitor không còn hiệu lực/)).toBeTruthy(); expect(opened).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('message.queued · Peter'));
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id:'message.queued:m1' })));
 });
});
