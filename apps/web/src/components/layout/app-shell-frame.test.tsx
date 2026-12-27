/**
 * S1 app frame: floating mobile header + bottom menu (four
 * destinations; unbuilt ones open a "Sắp có" page), outlet
 * padding, read-only chat footer and
 * desktop page header. Class assertions pin the plan mục 0
 * geometry jsdom cannot lay out.
 */
import { useEffect } from 'react';
import {
  act, fireEvent, render, screen,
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

/**
 * Passive-effect probe for the measure-before-paint contract.
 * Placed BEFORE the measured element in the tree, its useEffect
 * runs before any passive effect inside the measured subtree,
 * so the value it captures is exactly what the layout phase
 * (useLayoutEffect) had published. If the first measure ever
 * regresses to useEffect, the probe captures '' instead of the
 * real height and the test fails — render() flushing passive
 * effects cannot mask the regression.
 */
function PassiveHeightProbe({ varName, onPassive }: {
  varName: '--mobile-menu-height' | '--readonly-footer-height';
  onPassive: (value: string) => void;
}) {
  useEffect(() => {
    onPassive(document.documentElement.style.getPropertyValue(varName));
  }, [varName, onPassive]);
  return null;
}

/** jsdom has no layout: report a fixed rendered height. */
function stubRenderedHeight(getHeight: () => number) {
  return vi.spyOn(
    HTMLElement.prototype, 'getBoundingClientRect',
  ).mockImplementation(() => {
    const height = getHeight();
    return {
      height, width: 366, top: 0, left: 12, right: 378,
      bottom: height, x: 12, y: 0, toJSON: () => ({}),
    } as DOMRect;
  });
}

describe('S1 mobile bottom menu', () => {
  it('always four destinations; no Sắp có text on buttons', () => {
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
      'Dashboard', 'Messenger', 'Monitor', 'Danh bạ',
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
    // Quiet selected state: bold icon + semibold, no filled pill.
    const monitor = screen.getByRole('button', { name: 'Monitor' });
    expect(monitor).toHaveAttribute('aria-current', 'page');
    expect(monitor.className).not.toContain('bg-[var(--bg-selected)]');
    expect(monitor.className).toContain('font-semibold');
    expect(monitor.querySelector('svg')?.getAttribute('stroke-width'))
      .toBe('2.4');
    expect(monitor.className).toContain('rounded-[24px]');
    expect(monitor.className).toContain('min-h-14');
    expect(monitor.className).toContain('min-w-11');
    expect(monitor.querySelector('svg')?.getAttribute('class'))
      .toContain('size-[22px]');
    expect(monitor.textContent).toContain('Monitor');
    // Unbuilt destination: plain icon + name, balanced with rest.
    const dashboard = screen.getByRole('button', { name: 'Dashboard' });
    expect(dashboard).not.toHaveAttribute('aria-disabled');
    expect(dashboard.textContent).not.toContain('Sắp có');
    expect(dashboard.querySelector('svg')?.getAttribute('stroke-width'))
      .toBe('1.75');
    // No fake badge numbers anywhere in the menu.
    expect(nav.textContent).not.toMatch(/\d/);
  });

  it('unbuilt destination opens coming-soon page via callback', async () => {
    const onNavigate = vi.fn();
    const onPlaceholder = vi.fn();
    render(
      <MobileBottomNav
        destinations={bottomNavDestinations({ messages: 'messages' })}
        activeRoute="messages"
        onNavigate={onNavigate}
        onPlaceholder={onPlaceholder}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Danh bạ' }));
    expect(onPlaceholder).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'directory', label: 'Danh bạ' }));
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

  it('publishes >64px menu height in layout phase, before passive effects', () => {
    // First painted frame (PR #106): menu already 96px tall at
    // 200% text on first render, so --mobile-menu-height must
    // carry 96px before paint — the 64px tokens.css fallback
    // would leave the composer covered for one frame. The
    // probe sits before the nav, so its passive effect runs
    // before any passive effect in the nav subtree; it can
    // only see 96px if the first measure ran in the layout
    // phase. No ResizeObserver here: cleanup must still remove
    // the inline variable on unmount.
    vi.stubGlobal('ResizeObserver', undefined);
    const rect = stubRenderedHeight(() => 96);
    try {
      let seenByPassive: string | null = null;
      const { unmount } = render(
        <>
          <PassiveHeightProbe
            varName="--mobile-menu-height"
            onPassive={(value) => { seenByPassive = value; }}
          />
          <MobileBottomNav
            destinations={bottomNavDestinations({ messages: 'messages' })}
            activeRoute="messages"
            onNavigate={() => undefined}
          />
        </>,
      );
      expect(seenByPassive).toBe('96px');
      expect(document.documentElement.style
        .getPropertyValue('--mobile-menu-height')).toBe('96px');
      unmount();
      expect(document.documentElement.style
        .getPropertyValue('--mobile-menu-height')).toBe('');
    } finally {
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('zero height publishes nothing, keeping the fallback', () => {
    // Desktop display:none (and plain jsdom) measures 0: the
    // hook must not overwrite the tokens.css fallback with 0px.
    const rect = stubRenderedHeight(() => 0);
    try {
      const { unmount } = render(
        <MobileBottomNav
          destinations={bottomNavDestinations({ messages: 'messages' })}
          activeRoute="messages"
          onNavigate={() => undefined}
        />,
      );
      expect(document.documentElement.style
        .getPropertyValue('--mobile-menu-height')).toBe('');
      unmount();
      expect(document.documentElement.style
        .getPropertyValue('--mobile-menu-height')).toBe('');
    } finally {
      rect.mockRestore();
    }
  });

  it('read-only footer height measured before paint, position unchanged', () => {
    // Shared-hook regression: the footer pill grows past its
    // 44px fallback when the notice wraps; its height must be
    // published in the layout phase too, while its stacking
    // position above the menu stays exactly as before.
    const rect = stubRenderedHeight(() => 72);
    try {
      let seenByPassive: string | null = null;
      const { container, unmount } = render(
        <>
          <PassiveHeightProbe
            varName="--readonly-footer-height"
            onPassive={(value) => { seenByPassive = value; }}
          />
          <ReadOnlyChatFooter mode="messages" />
        </>,
      );
      expect(seenByPassive).toBe('72px');
      expect(document.documentElement.style
        .getPropertyValue('--readonly-footer-height')).toBe('72px');
      const footer = container
        .querySelector('[data-readonly-chat-footer]');
      expect(footer?.className).toContain(
        'bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)]');
      unmount();
      expect(document.documentElement.style
        .getPropertyValue('--readonly-footer-height')).toBe('');
    } finally {
      rect.mockRestore();
    }
  });
});

describe('S1 app shell frame', () => {
  it('floating header, outlet padding, sidebar slot, menu', () => {
    render(
      <AppShellFrame
        sidebar={<aside aria-label="Chính">sidebar</aside>}
        headerTitle="Monitor"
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
    // Logo mark + screen title, no app-name pill.
    expect(header?.textContent).toContain('Monitor');
    expect(header?.textContent).not.toContain('KANSO Relay');
    expect(header?.querySelector('[data-mobile-header-title]'))
      .toBeTruthy();
    expect(outlet?.className).toContain('scroll-padding-bottom');
    // Unbuilt Dashboard opens the coming-soon page in the outlet.
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    expect(document.querySelector('[data-coming-soon]')?.textContent)
      .toContain('Mục này sắp có, chưa mở.');
    expect(screen.queryByText('outlet content')).not.toBeInTheDocument();
    expect(header?.textContent).toContain('Dashboard');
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
