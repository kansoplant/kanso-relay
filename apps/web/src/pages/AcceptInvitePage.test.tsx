import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AcceptInvitePage } from './AcceptInvitePage';
import { ApiError } from '@/lib/api';
import type { IdentityApi } from '@/lib/identity-api';

const ACCEPTED = {
  accepted: true, organizationId: 'org-1', role: 'monitor' as const,
  grantCount: 0, signedIn: true, redirectTo: null,
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({ members: [], currentRole: null, organizationName: null })),
    listInvites: vi.fn(async () => []),
    createInvite: vi.fn(async (body) => ({ id: 'i1', status: 'pending' as const, expiresAt: null, createdAt: null, ...body })),
    resendInvite: vi.fn(async () => undefined),
    revokeInvite: vi.fn(async () => undefined),
    previewInvite: vi.fn(async () => ({
      organizationName: null, organizationId: 'org-1', role: 'monitor' as const,
      email: 'invited@example.com', emailMasked: 'i***@example.com',
      expiresAt: '2999-01-01T00:00:00Z', googleAvailable: true,
    })),
    acceptInvite: vi.fn(async () => ACCEPTED),
    startGoogleAccept: vi.fn(async () => undefined),
    completeGoogleAccept: vi.fn(async () => ACCEPTED),
    ...overrides,
  };
}

describe('AcceptInvitePage', () => {
  it('previews role/invited email with the exact-email notice', async () => {
    const api = fakeApi();
    render(<AcceptInvitePage token="tok-1" api={api} />);
    expect(await screen.findByText(/KANSO Relay/)).toBeInTheDocument();
    expect(screen.getByText('Chỉ xem')).toBeInTheDocument();
    expect(screen.getByText(/invited@example\.com/)).toBeInTheDocument();
    expect(screen.getByText(/đúng địa chỉ email đã được mời/)).toBeInTheDocument();
    expect(api.previewInvite).toHaveBeenCalledWith('tok-1');
  });

  it('sets a password and accepts with displayName + invited email', async () => {
    const api = fakeApi();
    const navigate = vi.fn();
    render(<AcceptInvitePage token="tok-1" api={api} navigate={navigate} />);
    await screen.findByText(/KANSO Relay/);
    fireEvent.change(screen.getByLabelText('Tên hiển thị'), { target: { value: 'New User' } });
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), { target: { value: 'long-enough' } });
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu'), { target: { value: 'long-enough' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu và tham gia' }));
    await waitFor(() => expect(api.acceptInvite).toHaveBeenCalledWith(
      'tok-1', 'long-enough',
      { displayName: 'New User', email: 'invited@example.com' },
    ));
    expect(await screen.findByRole('status')).toHaveTextContent(/Đã chấp nhận lời mời/);
    expect(screen.getByRole('status')).toHaveTextContent(/đã được đăng nhập/);
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('existing account (signedIn=false) is told to use the old password', async () => {
    const api = fakeApi({
      acceptInvite: vi.fn(async () => ({ ...ACCEPTED, signedIn: false })),
    });
    render(<AcceptInvitePage token="tok-1" api={api} />);
    await screen.findByText(/KANSO Relay/);
    // No password-less accept path exists in the backend contract.
    expect(screen.queryByRole('button', { name: /không đặt mật khẩu/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), { target: { value: 'long-enough' } });
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu'), { target: { value: 'long-enough' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu và tham gia' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/mật khẩu cũ/);
  });

  it('rejects short or mismatched passwords without calling the API', async () => {
    const api = fakeApi();
    render(<AcceptInvitePage token="tok-1" api={api} />);
    await screen.findByText(/KANSO Relay/);
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), { target: { value: 'short' } });
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu'), { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu và tham gia' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/ít nhất 8 ký tự/);
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), { target: { value: 'long-enough' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu và tham gia' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/chưa khớp/);
    expect(api.acceptInvite).not.toHaveBeenCalled();
  });

  it('starts Google acceptance with the invite token', async () => {
    const api = fakeApi();
    const navigate = vi.fn();
    render(<AcceptInvitePage token="tok-1" api={api} navigate={navigate} />);
    await screen.findByText(/KANSO Relay/);
    fireEvent.click(screen.getByRole('button', { name: /Tiếp tục với Google/ }));
    await waitFor(() => expect(api.startGoogleAccept).toHaveBeenCalledWith('tok-1', navigate));
  });

  it('hides Google when the preview says it is unavailable', async () => {
    const api = fakeApi({
      previewInvite: vi.fn(async () => ({
        organizationName: null, organizationId: 'org-1', role: 'monitor' as const,
        email: 'invited@example.com', emailMasked: 'i***@example.com',
        expiresAt: null, googleAvailable: false,
      })),
    });
    render(<AcceptInvitePage token="tok-1" api={api} />);
    await screen.findByText(/KANSO Relay/);
    expect(screen.queryByRole('button', { name: /Tiếp tục với Google/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Mật khẩu mới')).toBeInTheDocument();
  });

  it('shows a clear message for an expired/used invite', async () => {
    const api = fakeApi({
      previewInvite: vi.fn(async () => { throw new ApiError('NOT_FOUND', 404, 'gone'); }),
    });
    render(<AcceptInvitePage token="tok-1" api={api} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/không còn hiệu lực/);
    expect(screen.queryByLabelText('Mật khẩu mới')).not.toBeInTheDocument();
  });

  it('missing token (stripped/reloaded link) explains without calling preview', async () => {
    const api = fakeApi();
    render(<AcceptInvitePage token={null} api={api} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/thiếu mã xác nhận/);
    expect(api.previewInvite).not.toHaveBeenCalled();
  });
});
