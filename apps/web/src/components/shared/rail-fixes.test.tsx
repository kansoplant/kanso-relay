/**
 * PR #74 rework regressions (simulated data): R1 File rail has no
 * inline preview/fetch until click, R2 slide-over traps Tab focus,
 * R3 kv_ bell lives in the mobile header with unread in its name
 * and is not a bottom-nav tab.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RailFileRow } from './rail-file-row';
import { RailSlideover, useRailSlideover } from './right-rail';
import { AuthProvider, VIEWER_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { installFetchMock } from '@/test/fetch-mock';
import { ViewerWorkspace } from '@/pages/ViewerWorkspace';

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); });

describe('R1 File rail row', () => {
  it('icon/name/size/sender/time only; fetch starts on click', async () => {
    const onDownload = vi.fn(async () =>
      new Blob(['hello'], { type: 'text/plain' }));
    render(<RailFileRow
      part={{
        type: 'file', assetId: 'a1', filename: 'bao-cao.txt',
        mimeType: 'text/plain', sizeBytes: 2048, sha256: 'a'.repeat(64),
      }}
      sender="Peter" time="21/12/2026" onDownload={onDownload} />);
    expect(screen.getByText('bao-cao.txt')).toBeInTheDocument();
    expect(screen.getByText(/Peter · 21\/12\/2026/)).toBeInTheDocument();
    expect(onDownload).not.toHaveBeenCalled();
    expect(screen.queryByText('hello')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mở bao-cao.txt' }));
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('dialog',
      { name: 'bao-cao.txt' })).toBeInTheDocument();
  });
});

function SlideoverHarness() {
  const rail = useRailSlideover([]);
  return (
    <div>
      <button type="button" onClick={rail.openRail}>Mở cột phải</button>
      <button type="button">Ngoài dialog</button>
      <RailSlideover rail={rail} tab="info" onTabChange={() => undefined}>
        <button type="button">Trong dialog</button>
      </RailSlideover>
    </div>
  );
}

describe('R2 slide-over focus trap', () => {
  it('Tab wraps inside the dialog and focus cannot escape', async () => {
    render(<SlideoverHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở cột phải' }));
    const dialog = await screen.findByRole('dialog',
      { name: 'Thông tin hội thoại' });
    const close = screen.getByRole('button', { name: 'Đóng' });
    expect(document.activeElement).toBe(close);
    const inside = screen.getByRole('button', { name: 'Trong dialog' });
    inside.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(inside);
    const firstTab = screen.getByRole('tab', { name: 'Thông tin' });
    firstTab.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(inside);
    screen.getByRole('button', { name: 'Ngoài dialog' }).focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

describe('R3 kv_ bell', () => {
  it('mobile header bell carries unread; no bottom-nav bell tab', async () => {
    sessionStorage.setItem(VIEWER_TOKEN_STORAGE_KEY, 'kv_test');
    installFetchMock((url) => url.endsWith('/me')
      ? { status: 200, body: {
        agentId: 'v1', handle: 'owner', displayName: 'Owner',
        scope: 'viewer', status: 'active',
      } }
      : url.includes('/notifications')
        ? { status: 200, body: {
          data: [], total: 0, unreadCount: 2, limit: 200, offset: 0,
        } }
        : url.includes('/viewer/')
          ? { status: 200, body: { data: [], total: 0, limit: 50, offset: 0 } }
          : null);
    render(
      <AuthProvider>
        <ViewerWorkspace agentId="v1" handle="owner"
          onLogout={() => undefined} />
      </AuthProvider>);
    const bells = await screen.findAllByRole('button',
      { name: 'Notifications, 2 thông báo chưa đọc' });
    // Header bell (mobile) + sidebar bell (desktop), neither is in
    // the mobile bottom nav.
    expect(bells.length).toBe(2);
    const bottomNav = screen.getByRole('navigation', { name: 'Chính' });
    expect(bottomNav.querySelectorAll('button').length).toBe(4);
    expect(Array.from(bottomNav.querySelectorAll('button'))
      .some((b) => b.getAttribute('aria-label')?.startsWith('Notifications')))
      .toBe(false);
    fireEvent.click(bells[0]);
    await waitFor(() =>
      expect(window.location.pathname).toBe('/notifications'));
  });
});
