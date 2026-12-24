/**
 * S1 app frame: floating mobile header + bottom menu (four
 * destinations, "Sắp có" placeholders with aria-disabled +
 * aria-live toast), outlet padding, read-only chat footer and
 * desktop page header. Class assertions pin the plan mục 0
 * geometry jsdom cannot lay out.
 */
import {
  act, fireEvent, render, screen, waitFor,
} from '@testing-library/react';
import tokensCss from '../../styles/tokens.css?raw';
import { describe, expect, it, vi } from 'vitest';
import { AppShellFrame } from './app-shell-frame';
import {
  MobileBottomNav, bottomNavDestinations,
} from './mobile-bottom-nav';
import { PageHeader } from './page-header';
import {
  CHAT_TIMELINE_END_PADDING_CLASS, ReadOnlyChatFooter,
} from '@/components/shared/read-only-chat-footer';

describe('S1 mobile bottom menu', () => {
  it('always four destinations; placeholder labelled Sắp có', () => {
    const onNavigate = vi.fn();
    render(
      <MobileBottomNav
        destinations={bottomNavDestinations({
          messages: 'messages', monitor: 'monitor',
        })}
        activeRoute="monitor"
        onNavigate={onNavigate}
      />,
    );
    const nav = screen.getByRole('navigation', { name: 'Chính' });
    const buttons = Array.from(nav.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Dashboard, sắp có, chưa mở', 'Messenger', 'Monitor',
      'Danh bạ, sắp có, chưa mở',
    ]);
    // Floating pill geometry (plan mục 0).
    expect(nav.className).toContain('fixed');
    expect(nav.className).toContain('inset-x-3');
    expect(nav.className).toContain(
      'bottom-[calc(12px+env(safe-area-inset-bottom))]');
    expect(nav.className).toContain('min-h-16');
    expect(nav.className).toContain('rounded-[32px]');
    expect(nav.className).toContain('backdrop-blur-[16px]');
    // Translucent surface via token: Tailwind generates no
    // utility for bg-[var(--bg-surface)]/85 (re-review blocker).
    expect(nav.className).toContain('bg-[var(--bg-surface-translucent)]');
    expect(nav.className).not.toContain('/85');
    expect(tokensCss).toContain(
      '--bg-surface-translucent: color-mix(in srgb, var(--bg-surface) 85%, transparent)');
    expect(nav.className).toContain('z-[var(--z-mobile-menu)]');
    expect(nav.className).toContain('md:hidden');
    // Selected pill + icon/label sizes.
    const monitor = screen.getByRole('button', { name: 'Monitor' });
    expect(monitor).toHaveAttribute('aria-current', 'page');
    expect(monitor.className).toContain('bg-[var(--bg-selected)]');
    expect(monitor.className).toContain('rounded-[24px]');
    expect(monitor.className).toContain('min-h-14');
    expect(monitor.className).toContain('min-w-11');
    expect(monitor.querySelector('svg')?.getAttribute('class'))
      .toContain('size-[22px]');
    expect(monitor.textContent).toContain('Monitor');
    // Placeholder: aria-disabled, never disabled, Sắp có 12/14.
    const dashboard = screen.getByRole('button', {
      name: 'Dashboard, sắp có, chưa mở',
    });
    expect(dashboard).toHaveAttribute('aria-disabled', 'true');
    expect(dashboard).not.toBeDisabled();
    expect(dashboard.textContent).toContain('Sắp có');
    const sapCo = Array.from(dashboard.querySelectorAll('span'))
      .find((s) => s.textContent === 'Sắp có');
    expect(sapCo?.className).toContain('text-[12px]');
    expect(sapCo?.className).toContain('leading-[14px]');
    expect(sapCo?.className).toContain('text-[var(--text-secondary)]');
    // No fake badge numbers anywhere in the menu.
    expect(nav.textContent).not.toMatch(/\d/);
  });

  it('placeholder activation shows toast via aria-live, no navigation', async () => {
    const onNavigate = vi.fn();
    render(
      <MobileBottomNav
        destinations={bottomNavDestinations({ messages: 'messages' })}
        activeRoute="messages"
        onNavigate={onNavigate}
      />,
    );
    const danhBa = screen.getByRole('button', {
      name: 'Danh bạ, sắp có, chưa mở',
    });
    danhBa.focus();
    fireEvent.click(danhBa);
    const status = await screen.findByRole('status');
    await waitFor(() => expect(status.textContent)
      .toContain('Mục này sắp có, chưa mở'));
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status.className).toContain('z-[var(--z-toast)]');
    // Toast sits above the measured menu height, not fixed 64px.
    expect(status.className).toContain(
      'bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)]');
    expect(status.className).not.toContain('64px');
    // Focus is not stolen by the toast.
    expect(document.activeElement).toBe(danhBa);
    expect(onNavigate).not.toHaveBeenCalled();
    // Real destination navigates.
    fireEvent.click(screen.getByRole('button', { name: 'Messenger' }));
    expect(onNavigate).toHaveBeenCalledWith('messages');
  });
});

describe('S1 measured menu height (200% text)', () => {
  it('publishes real height var; offsets follow it', () => {
    // Menu grows past 64px when labels wrap at 200% text zoom
    // on a 390px phone; ResizeObserver reports the real height.
    let notify: (() => void) | null = null;
    class FakeResizeObserver {
      constructor(cb: () => void) { notify = cb; }
      observe() { /* jsdom: no layout */ }
      disconnect() { /* noop */ }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    let height = 64;
    const rect = vi.spyOn(
      HTMLElement.prototype, 'getBoundingClientRect',
    ).mockImplementation(() => ({
      height, width: 366, top: 0, left: 12, right: 378,
      bottom: height, x: 12, y: 0, toJSON: () => ({}),
    } as DOMRect));
    try {
      const { unmount } = render(
        <MobileBottomNav
          destinations={bottomNavDestinations({ messages: 'messages' })}
          activeRoute="messages"
          onNavigate={() => undefined}
        />,
      );
      const root = document.documentElement;
      expect(root.style.getPropertyValue('--mobile-menu-height'))
        .toBe('64px');
      height = 96; // wrapped labels at 200% text
      act(() => notify?.());
      expect(root.style.getPropertyValue('--mobile-menu-height'))
        .toBe('96px');
      unmount();
      expect(root.style.getPropertyValue('--mobile-menu-height'))
        .toBe('');
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe('S1 app shell frame', () => {
  it('floating header, outlet padding, sidebar slot, menu', () => {
    render(
      <AppShellFrame
        sidebar={<aside aria-label="Chính">sidebar</aside>}
        headerTitle="KANSO Relay"
        headerActions={<button type="button">Cài đặt</button>}
        destinations={bottomNavDestinations({
          messages: 'messages', monitor: 'monitor', directory: 'directory',
        })}
        activeRoute="messages"
        onNavigate={() => undefined}
      >
        <p>outlet content</p>
      </AppShellFrame>,
    );
    expect(screen.getByText('outlet content')).toBeInTheDocument();
    expect(screen.getByText('sidebar')).toBeInTheDocument();
    const header = document.querySelector('[data-mobile-app-header]');
    expect(header?.className).toContain('fixed');
    expect(header?.className).toContain('inset-x-3');
    expect(header?.className).toContain(
      'top-[calc(8px+env(safe-area-inset-top))]');
    expect(header?.className).toContain('h-14');
    expect(header?.className).toContain('z-[var(--z-mobile-header)]');
    expect(header?.className).toContain('md:hidden');
    const outlet = document.querySelector('[data-shell-outlet]');
    expect(outlet?.className).toContain(
      'pt-[calc(8px+env(safe-area-inset-top)+56px+8px)]');
    expect(outlet?.className).toContain(
      'pb-[calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+16px)]');
    expect(outlet?.className).not.toContain('64px');
    // Floating header pill uses the translucent token too.
    expect(header?.querySelector('div')?.className)
      .toContain('bg-[var(--bg-surface-translucent)]');
    expect(outlet?.className).toContain('scroll-padding-bottom');
    expect(screen.getByRole('button', {
      name: 'Dashboard, sắp có, chưa mở',
    })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Danh bạ' }))
      .toBeInTheDocument();
  });
});

describe('S1 read-only chat footer', () => {
  it('pill above menu, no composer controls', () => {
    const { container } = render(<ReadOnlyChatFooter mode="messages" />);
    expect(screen.getByText(
      'Chỉ xem — chưa gửi tin được từ giao diện này.'))
      .toBeInTheDocument();
    const footer = container.querySelector('[data-readonly-chat-footer]');
    expect(footer?.className).toContain('fixed');
    expect(footer?.className).toContain('inset-x-3');
    expect(footer?.className).toContain(
      'bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)]');
    expect(footer?.className).not.toContain('64px');
    expect(footer?.className).toContain('min-h-11');
    expect(footer?.className).toContain('rounded-[22px]');
    expect(footer?.className).toContain('z-[var(--z-readonly-footer)]');
    expect(footer?.className).toContain('text-[12px]');
    expect(container.querySelector('input, textarea, button'))
      .toBeNull();
    expect(CHAT_TIMELINE_END_PADDING_CLASS).toContain(
      '12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px+var(--readonly-footer-height)+16px');
    expect(CHAT_TIMELINE_END_PADDING_CLASS).not.toContain('64px');
    expect(CHAT_TIMELINE_END_PADDING_CLASS).not.toContain('44px');
    expect(CHAT_TIMELINE_END_PADDING_CLASS)
      .toContain('scroll-padding-bottom');
  });

  it('monitor wording stays read-only', () => {
    render(<ReadOnlyChatFooter mode="monitor" />);
    expect(screen.getByText(/Chỉ xem — Monitor/)).toBeInTheDocument();
  });
});

describe('S1 desktop page header', () => {
  it('title/description, bell hidden without capability', () => {
    render(
      <PageHeader title="Cài đặt tổ chức" description="Quản trị tổ chức." />,
    );
    const heading = screen.getByRole('heading', {
      name: 'Cài đặt tổ chức',
    });
    expect(heading.className).toContain('text-[22px]');
    expect(heading.className).toContain('leading-[28px]');
    expect(screen.queryByRole('button', { name: /Thông báo/ }))
      .not.toBeInTheDocument();
    const header = document.querySelector('[data-page-header]');
    expect(header?.className).toContain('px-6');
    expect(header?.className).toContain('py-4');
    expect(header?.className).toContain('md:block');
  });

  it('bell renders only with a real capability + unread', () => {
    const onOpen = vi.fn();
    render(
      <PageHeader title="Hồ sơ cá nhân"
        bell={{ unread: 2, onOpen }} />,
    );
    const bell = screen.getByRole('button', {
      name: 'Thông báo, 2 thông báo chưa đọc',
    });
    expect(bell.className).toContain('size-10');
    fireEvent.click(bell);
    expect(onOpen).toHaveBeenCalledOnce();
  });
});
