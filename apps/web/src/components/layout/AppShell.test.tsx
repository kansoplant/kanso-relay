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
    for (const label of ['Messages', 'Monitor', 'Directory', 'Notifications', 'Settings', 'Profile']) {
      expect(screen.getAllByRole('button', { name: label }).length).toBeGreaterThan(0);
    }
    expect(screen.getAllByRole('button', { name: 'Messages' })[0]).toHaveAttribute('aria-current', 'page');

    fireEvent.click(screen.getAllByRole('button', { name: 'Directory' })[0]);
    expect(onNavigate).toHaveBeenCalledWith('directory');
  });

  it('shows the operator identity and logs out', async () => {
    render(
      <AuthProvider>
        <AppShell route="messages" onNavigate={() => undefined}>
          <p>page content</p>
        </AppShell>
      </AuthProvider>,
    );

    expect(await screen.findByText('Hanah — Chief Agent')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });
});
