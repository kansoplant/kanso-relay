import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '@/lib/auth';
import { ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { AppShell } from '@/components/layout/AppShell';
import { adminMe, installFetchMock } from '@/test/fetch-mock';

describe('AppShell', () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin');
    installFetchMock((url) => {
      if (url.endsWith('/me')) return { status: 200, body: adminMe() };
      return null;
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders all nav items and calls onNavigate', async () => {
    const onNavigate = vi.fn();
    render(
      <AuthProvider>
        <AppShell route="messages" onNavigate={onNavigate}>
          <p>page content</p>
        </AppShell>
      </AuthProvider>,
    );

    expect(await screen.findByText('page content')).toBeInTheDocument();
    // Desktop sidebar keeps all six; the mobile bottom menu
    // always shows Dashboard/Messenger/Monitor/Danh bạ (S1,
    // Dashboard is the "Sắp có" placeholder in this shell) with
    // bell, settings gear and profile in the floating header.
    for (const label of ['Messenger', 'Monitor', 'Thông báo', 'Danh bạ', 'Cài đặt']) {
      expect(screen.getAllByRole('button', { name: label })).toHaveLength(2);
    }
    // S0 Vietnamese nav labels on desktop sidebar and mobile alike.
    const bottomNav = screen.getAllByRole('navigation', { name: 'Chính' })
      .find((nav) => nav.querySelectorAll('button').length === 4);
    expect(bottomNav).toBeTruthy();
    expect(screen.getByRole('button', {
      name: 'Dashboard, sắp có, chưa mở',
    })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getAllByRole('button', { name: 'Messenger' })[0]).toHaveAttribute('aria-current', 'page');
    // Line icons size from the defined --icon-md token (an undefined
    // token rendered them at zero height in final M8.5 browser QC).
    const icon = screen.getAllByRole('button', { name: 'Messenger' })[0].querySelector('svg');
    expect(icon?.getAttribute('class')).toContain('size-[var(--icon-md)]');

    fireEvent.click(screen.getAllByRole('button', { name: 'Danh bạ' })[0]);
    expect(onNavigate).toHaveBeenCalledWith('directory');
    // Mobile settings gear must be reachable, not desktop-only.
    fireEvent.click(screen.getAllByRole('button', { name: 'Cài đặt' })[0]);
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it('shows the operator identity and logs out', async () => {
    render(
      <AuthProvider>
        <AppShell route="messages" onNavigate={() => undefined}>
          <p>page content</p>
        </AppShell>
      </AuthProvider>,
    );

    expect(await screen.findByRole('button', { name: /Hồ sơ cá nhân \(Hanah — Chief Agent\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });
});
