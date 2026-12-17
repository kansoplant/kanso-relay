import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AuthProvider, ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { adminMe, installFetchMock } from '@/test/fetch-mock';
import { ProfilePage } from './ProfilePage';
import { SearchPanel } from '@/components/shared/search-panel';
describe('ProfilePage + SearchPanel', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('loads/saves preferences, no fake M9 security controls', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    let saved: unknown = null;
    installFetchMock((url, init) => url.endsWith('/me') ? { status: 200, body: adminMe() }
      : url.includes('/profile/preferences') && init?.method === 'PATCH'
        ? (saved = JSON.parse(String(init.body)), { status: 200, body: { ...(saved as object), updatedAt: '2026-12-17T07:00:00Z' } })
        : url.includes('/profile/preferences')
          ? { status: 200, body: { theme: 'system', density: 'comfortable', language: 'vi', notificationsEnabled: true, updatedAt: null } } : null);
    render(<AuthProvider><ProfilePage displayName="Hanah" handle="muse-hanah" role="Admin" /></AuthProvider>);
    fireEvent.change(await screen.findByLabelText('Giao diện'), { target: { value: 'dark' } });
    fireEvent.click(screen.getByText('Lưu tùy chọn'));
    expect(await screen.findByText('Đã lưu.')).toBeTruthy();
    expect(saved).toMatchObject({ theme: 'dark' });
    expect(screen.getByText(/mật khẩu, 2FA và phiên thuộc M9/)).toBeTruthy();
    expect(screen.queryByLabelText(/mật khẩu/i)).toBeNull();
  });
  it('search shows metadata results only', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    installFetchMock((url) => url.endsWith('/me') ? { status: 200, body: adminMe() }
      : url.includes('/search') ? { status: 200, body: { total: 1, limit: 50, data: [
        { kind: 'document', id: 'a1', title: 'peter-report.pdf', subtitle: 'Tài liệu · application/pdf · 123 bytes', threadId: 't1' }] } } : null);
    render(<AuthProvider><SearchPanel /></AuthProvider>);
    fireEvent.change(screen.getByLabelText('Tìm metadata'), { target: { value: 'peter' } });
    fireEvent.click(screen.getByText('Tìm'));
    expect(await screen.findByText('peter-report.pdf')).toBeTruthy();
    expect(screen.getByText(/không tìm nội dung tin nhắn/)).toBeTruthy();
  });
  it('search results are actionable in their own mode', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    installFetchMock((url) => url.endsWith('/me') ? { status: 200, body: adminMe() }
      : url.includes('/search') ? { status: 200, body: { total: 3, limit: 50, data: [
        { kind: 'directory', id: 'agent-peter', title: 'Peter', subtitle: 'agent · muse-peter' },
        { kind: 'thread', id: 't-msg', title: 'Hanah, Peter', subtitle: 'Messages · Cá nhân', threadId: 't-msg', mode: 'messages' },
        { kind: 'document', id: 'a-mon', title: 'monitor-note.pdf', subtitle: 'Tài liệu', threadId: 't-mon', mode: 'monitor' }] } } : null);
    const onOpenThread = vi.fn(); const onOpenDirectory = vi.fn();
    render(<AuthProvider><SearchPanel onOpenThread={onOpenThread} onOpenDirectory={onOpenDirectory} /></AuthProvider>);
    fireEvent.change(screen.getByLabelText('Tìm metadata'), { target: { value: 'peter' } });
    fireEvent.click(screen.getByText('Tìm'));
    fireEvent.click(await screen.findByText('Peter'));
    expect(onOpenDirectory).toHaveBeenCalledWith('agent-peter');
    fireEvent.click(screen.getByText('Hanah, Peter'));
    expect(onOpenThread).toHaveBeenCalledWith('t-msg', 'messages');
    fireEvent.click(screen.getByText('monitor-note.pdf'));
    expect(onOpenThread).toHaveBeenCalledWith('t-mon', 'monitor');
  });
});
