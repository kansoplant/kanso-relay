import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GoogleCompletePage } from './GoogleCompletePage';
import { ApiError } from '@/lib/api';
import type { IdentityApi } from '@/lib/identity-api';

const ACCEPTED = {
  accepted: true, organizationId: 'org-1', role: 'participant' as const,
  grantCount: 1, signedIn: null, redirectTo: null,
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({ members: [], currentRole: null, organizationName: null })),
    listInvites: vi.fn(async () => []),
    createInvite: vi.fn(async (body) => ({ id: 'i1', status: 'pending' as const, expiresAt: null, createdAt: null, ...body })),
    resendInvite: vi.fn(async () => undefined),
    revokeInvite: vi.fn(async () => undefined),
    previewInvite: vi.fn(async () => ({
      organizationName: null, organizationId: 'org-1', role: 'participant' as const,
      email: 'invited@example.com', emailMasked: 'i***@example.com',
      expiresAt: null, googleAvailable: true,
    })),
    acceptInvite: vi.fn(async () => ({ ...ACCEPTED, signedIn: true })),
    startGoogleAccept: vi.fn(async () => undefined),
    completeGoogleAccept: vi.fn(async () => ACCEPTED),
    ...overrides,
  };
}

describe('GoogleCompletePage', () => {
  it('calls google/complete once, then shows success', async () => {
    const api = fakeApi();
    const navigate = vi.fn();
    const { rerender } = render(<GoogleCompletePage api={api} navigate={navigate} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Đang hoàn tất/);
    expect(await screen.findByText(/Đã chấp nhận lời mời/)).toBeInTheDocument();
    expect(screen.getByText('Participant')).toBeInTheDocument();
    rerender(<GoogleCompletePage api={api} navigate={navigate} />);
    await waitFor(() => expect(api.completeGoogleAccept).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });

  it('email mismatch tells the user to pick the invited Google account', async () => {
    const api = fakeApi({
      completeGoogleAccept: vi.fn(async () => {
        throw new ApiError('FORBIDDEN', 403, 'mismatch', { identityCode: 'invite_email_mismatch' });
      }),
    });
    render(<GoogleCompletePage api={api} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/không khớp email được mời/);
  });

  it('expired binding tells the user to restart from the mail link', async () => {
    const api = fakeApi({
      completeGoogleAccept: vi.fn(async () => {
        throw new ApiError('DUPLICATE_REQUEST', 410, 'gone', { identityCode: 'invite_binding_expired' });
      }),
    });
    const navigate = vi.fn();
    render(<GoogleCompletePage api={api} navigate={navigate} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/đã hết hạn/);
    fireEvent.click(screen.getByRole('button', { name: 'Về trang đăng nhập' }));
    expect(navigate).toHaveBeenCalledWith('/');
  });
});
