import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, ADMIN_TOKEN_STORAGE_KEY, VIEWER_TOKEN_STORAGE_KEY, useAuth } from './auth';
import { LoginForm } from '@/components/LoginForm';
import type { WhoAmIResponse } from '@kanso-relay/shared';

const adminMe: WhoAmIResponse = {
  agentId: 'agent-1',
  handle: 'muse-hanah',
  displayName: 'Hanah',
  title: 'Chief Agent',
  scope: 'admin',
  status: 'active',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function SessionProbe() {
  const { me, isAuthenticated, logout } = useAuth();
  return (
    <div>
      <span data-testid="auth-state">{isAuthenticated ? 'signed-in' : 'signed-out'}</span>
      <span data-testid="handle">{me?.handle ?? ''}</span>
      <button type="button" onClick={logout}>
        Log out
      </button>
    </div>
  );
}

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe('AuthProvider + LoginForm', () => {
  it('logs in with a valid admin token and stores it in sessionStorage only', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(jsonResponse(adminMe)),
    );
    render(
      <AuthProvider>
        <LoginForm />
        <SessionProbe />
      </AuthProvider>,
    );
    fireEvent.change(screen.getByLabelText('Token đăng nhập'), { target: { value: 'kr_admin-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở Messages' }));
    await waitFor(() =>
      expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in'),
    );
    expect(screen.getByTestId('handle')).toHaveTextContent('muse-hanah');
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBe('kr_admin-token');
    expect(localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('rejects a wrong/expired token with a 401 message and stays signed out', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'bad token' } }, 401),
      ),
    );
    render(
      <AuthProvider>
        <LoginForm />
        <SessionProbe />
      </AuthProvider>,
    );
    fireEvent.change(screen.getByLabelText('Token đăng nhập'), { target: { value: 'kr_wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở Messages' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid or expired token'),
    );
    expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out');
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('rejects an agent token without viewer or admin scope', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(jsonResponse({ ...adminMe, scope: 'messaging' })),
    );
    render(
      <AuthProvider>
        <LoginForm />
      </AuthProvider>,
    );
    fireEvent.change(screen.getByLabelText('Token đăng nhập'), { target: { value: 'kr_agent-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở Messages' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Dùng mã xem do Chủ sở hữu cấp hoặc mã quản trị.'),
    );
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('accepts and stores a separate viewer token', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(jsonResponse({ ...adminMe, scope: 'viewer' })));
    render(<AuthProvider><LoginForm /><SessionProbe /></AuthProvider>);
    fireEvent.change(screen.getByLabelText('Token đăng nhập'), { target: { value: 'kv_viewer-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở Monitor' }));
    await waitFor(() => expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in'));
    expect(sessionStorage.getItem(VIEWER_TOKEN_STORAGE_KEY)).toBe('kv_viewer-token');
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('restores a stored token on load and drops it on logout', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_admin-token');
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(jsonResponse(adminMe)),
    );
    render(
      <AuthProvider>
        <SessionProbe />
      </AuthProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-in'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Log out' }));
    await waitFor(() =>
      expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'),
    );
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });

  it('drops a stored token that the server no longer accepts', async () => {
    sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, 'kr_revoked');
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'revoked' } }, 401),
      ),
    );
    render(
      <AuthProvider>
        <SessionProbe />
      </AuthProvider>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('auth-state')).toHaveTextContent('signed-out'),
    );
    expect(sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY)).toBeNull();
  });
});
