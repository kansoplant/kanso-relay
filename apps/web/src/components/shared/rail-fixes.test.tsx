/**
 * PR #74 rework regressions (simulated data): R1 File rail has no
 * inline preview/fetch until click, R2 slide-over traps Tab focus,
 * inerts the background and yields Escape to a nested dialog,
 * R3 kv_ bell lives in the header (mobile + desktop) with unread
 * in its name and is not a sidebar/bottom-nav menu item.
 */
import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessibleDialog } from '../AccessibleDialog';
import { RailFileRow } from './rail-file-row';
import { RailLinkRow } from './rail-link-row';
import { formatDateTimeShort } from '@/lib/format';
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

  it('link row: one <a> in the file-row frame, short metadata', () => {
    const url = 'https://example.com/ke-hoach/chi-tiet-rat-dai'
      + '?utm_source=relay&ref=rail';
    const createdAt = '2026-12-17T01:00:00Z';
    const { container } = render(<RailLinkRow url={url}
      sender="Peter" createdAt={createdAt} />);
    const link = screen.getByRole('link',
      { name: /example\.com\/ke-hoach/ });
    // Whole row is the single external link; full URL in title.
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(link.getAttribute('href')).toBe(url);
    expect(link.getAttribute('title')).toBe(url);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(link.className).toContain('min-h-11');
    // Shared frame: 36px icon box, one-line name, ↗ trailing.
    expect(container.querySelector('.size-9')).not.toBeNull();
    const name = screen.getByText(/example\.com\/ke-hoach/);
    expect(name.className).toContain('truncate');
    expect(name.className)
      .toContain('text-[length:var(--text-footnote)]');
    expect(screen.getByText('↗')).toBeInTheDocument();
    // Small one-line metadata: Liên kết · sender · dd/MM/yyyy HH:mm.
    const meta = screen.getByText(
      `Liên kết · Peter · ${formatDateTimeShort(createdAt)}`);
    expect(meta.textContent)
      .toMatch(/Liên kết · Peter · \d{2}\/\d{2}\/2026 \d{2}:\d{2}$/);
    expect(meta.className).toContain('truncate');
    expect(meta.className)
      .toContain('text-[length:var(--text-caption2)]');
  });
});

function SlideoverHarness({ nested = false }: { nested?: boolean }) {
  const rail = useRailSlideover([]);
  return (
    <div>
      <button type="button" onClick={rail.openRail}>Mở cột phải</button>
      <button type="button">Ngoài dialog</button>
      <RailSlideover rail={rail} tab="info" onTabChange={() => undefined}>
        <button type="button">Trong dialog</button>
        {nested && (
          <div role="dialog" aria-modal="true" aria-label="Xem file">
            <button type="button">Đóng xem file</button>
          </div>
        )}
      </RailSlideover>
    </div>
  );
}

describe('R2 slide-over focus trap', () => {
  it('Tab wraps inside the dialog and focus cannot escape', async () => {
    render(<SlideoverHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở cột phải' }));
    const dialog = await screen.findByRole('dialog',
      { name: 'Chi tiết hội thoại' });
    const close = screen.getByRole('button', { name: 'Đóng chi tiết hội thoại' });
    expect(document.activeElement).toBe(close);
    const inside = screen.getByRole('button', { name: 'Trong dialog' });
    inside.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(inside);
    // Header close button is the first focusable in the panel.
    close.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(inside);
    screen.getByRole('button', { name: 'Ngoài dialog' }).focus();
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('background is inert while modal and restored on close', async () => {
    render(<SlideoverHarness />);
    const outside = screen.getByRole('button', { name: 'Ngoài dialog' });
    fireEvent.click(screen.getByRole('button', { name: 'Mở cột phải' }));
    await screen.findByRole('dialog', { name: 'Chi tiết hội thoại' });
    expect(outside.hasAttribute('inert')).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(outside.hasAttribute('inert')).toBe(false));
  });

  it('Escape closes only the nested dialog layer, not the rail', async () => {
    const { rerender } = render(<SlideoverHarness nested />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở cột phải' }));
    await screen.findByRole('dialog', { name: 'Chi tiết hội thoại' });
    fireEvent.keyDown(document, { key: 'Escape' });
    // Rail survives: the nested viewer owns this Escape.
    expect(screen.getByRole('dialog',
      { name: 'Chi tiết hội thoại' })).toBeInTheDocument();
    rerender(<SlideoverHarness />);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog',
      { name: 'Chi tiết hội thoại' })).not.toBeInTheDocument());
  });
});

/**
 * AddObserver shape: the dialog is a sibling of the rail (see
 * ConversationWorkspace), opened from a button inside the modal
 * slide-over. The rail trap must not steal its focus.
 */
function AddObserverHarness() {
  const rail = useRailSlideover([]);
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={rail.openRail}>Mở cột phải</button>
      <RailSlideover rail={rail} tab="info" onTabChange={() => undefined}>
        <button type="button" onClick={() => setOpen(true)}>
          Thêm người quan sát
        </button>
      </RailSlideover>
      <AccessibleDialog open={open} title="Thêm người quan sát"
        onClose={() => setOpen(false)}>
        <input aria-label="Tìm thành viên" />
        <button type="button">Cấp quyền xem</button>
      </AccessibleDialog>
    </div>
  );
}

describe('R2 AddObserver dialog over modal rail', () => {
  it('focus enters and stays in the dialog; Escape returns it', async () => {
    render(<AddObserverHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở cột phải' }));
    const railDialog = await screen.findByRole('dialog',
      { name: 'Chi tiết hội thoại' });
    const opener = screen.getByRole('button',
      { name: 'Thêm người quan sát' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog',
      { name: 'Thêm người quan sát' });
    // Initial focus lands in the dialog, not pulled back to rail.
    expect(dialog.contains(document.activeElement)).toBe(true);
    const search = screen.getByLabelText('Tìm thành viên');
    search.focus();
    expect(document.activeElement).toBe(search);
    // Tab from the last control wraps inside the dialog.
    screen.getByRole('button', { name: 'Cấp quyền xem' }).focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(railDialog.contains(document.activeElement)).toBe(false);
    // Escape closes only the dialog; rail stays, focus returns.
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog',
      { name: 'Thêm người quan sát' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog',
      { name: 'Chi tiết hội thoại' })).toBeInTheDocument();
    expect(document.activeElement).toBe(opener);
  });
});

describe('R3 kv_ bell', () => {
  it('header bell (mobile + desktop) carries unread; no sidebar/bottom-nav bell', async () => {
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
      { name: 'Thông báo, 2 thông báo chưa đọc' });
    // S1 frame: floating mobile header bell + desktop bell bar;
    // neither is a sidebar item nor a bottom-menu tab.
    expect(bells.length).toBe(2);
    for (const bell of bells) {
      expect(bell.closest('header')).not.toBeNull();
    }
    expect(screen.queryByRole('button', { name: 'Thông báo' }))
      .not.toBeInTheDocument();
    const bottomNav = screen.getByRole('navigation', { name: 'Chính' });
    expect(bottomNav.querySelectorAll('button').length).toBe(4);
    expect(Array.from(bottomNav.querySelectorAll('button'))
      .some((b) => b.getAttribute('aria-label')?.startsWith('Thông báo')))
      .toBe(false);
    expect(screen.getByRole('button', { name: 'Đăng xuất' }))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out' }))
      .not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',
      { name: 'Hồ sơ cá nhân' }));
    expect(await screen.findByText(/· Chỉ xem$/)).toBeInTheDocument();
    expect(screen.queryByText(/Viewer \/ Monitor/)).not.toBeInTheDocument();
    fireEvent.click(bells[0]);
    await waitFor(() =>
      expect(window.location.pathname).toBe('/notifications'));
  });
});
