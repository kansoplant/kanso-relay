import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MembersPage } from './MembersPage';
import type { IdentityApi, Invite, Member } from '@/lib/identity-api';

const MEMBERS: Member[] = [
  { id: 'u1', name: 'Owner One', email: 'owner@example.com', role: 'owner', joinedAt: '2026-12-01T00:00:00Z', isSelf: true },
  { id: 'u2', name: 'Participant Two', email: 'two@example.com', role: 'participant', joinedAt: '2026-12-02T00:00:00Z', isSelf: false },
];
const INVITES: Invite[] = [
  { id: 'i1', email: 'pending@example.com', role: 'monitor', status: 'pending', expiresAt: '2999-01-01T00:00:00Z', createdAt: null },
  { id: 'i2', email: 'old@example.com', role: 'participant', status: 'expired', expiresAt: '2020-01-01T00:00:00Z', createdAt: null },
  { id: 'i3', email: 'done@example.com', role: 'participant', status: 'accepted', expiresAt: null, createdAt: null },
];

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({ members: MEMBERS, currentRole: 'owner' as const, organizationName: 'KANSO' })),
    listInvites: vi.fn(async () => INVITES),
    createInvite: vi.fn(async (body) => ({ id: 'i9', status: 'pending' as const, expiresAt: null, createdAt: null, ...body })),
    resendInvite: vi.fn(async () => undefined),
    revokeInvite: vi.fn(async () => undefined),
    previewInvite: vi.fn(async () => ({
      organizationName: 'KANSO', organizationId: 'org-1', role: 'participant' as const,
      email: 'a@example.com', emailMasked: 'a***@example.com', expiresAt: null,
      googleAvailable: true,
    })),
    acceptInvite: vi.fn(async () => ({
      accepted: true, organizationId: 'org-1', role: 'participant' as const,
      grantCount: 0, signedIn: true, redirectTo: '/',
    })),
    startGoogleAccept: vi.fn(async () => undefined),
    completeGoogleAccept: vi.fn(async () => ({
      accepted: true, organizationId: 'org-1', role: 'participant' as const,
      grantCount: 0, signedIn: null, redirectTo: '/',
    })),
    ...overrides,
  };
}

describe('MembersPage (Settings > Members)', () => {
  it('shows members with detail control and pending invites only', async () => {
    render(<MembersPage api={fakeApi()} />);
    expect(await screen.findByText('Owner One')).toBeInTheDocument();
    expect(screen.getByText('Participant Two')).toBeInTheDocument();
    expect(screen.getByText('pending@example.com')).toBeInTheDocument();
    expect(screen.getByText('old@example.com')).toBeInTheDocument();
    expect(screen.queryByText('done@example.com')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Chi tiết thành viên Participant Two' })).toBeInTheDocument();
  });

  it('owner can invite an admin; dialog traps focus and returns it', async () => {
    const api = fakeApi();
    render(<MembersPage api={api} />);
    const opener = await screen.findByRole('button', { name: /Mời thành viên/ });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    const email = within(dialog).getByLabelText('Email người được mời');
    expect(email).toHaveFocus();
    expect(within(dialog).getByLabelText(/Quản trị/)).toBeInTheDocument();

    fireEvent.change(email, { target: { value: 'New@Example.com' } });
    fireEvent.click(within(dialog).getByLabelText(/Quản trị/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lời mời' }));
    await waitFor(() => expect(api.createInvite).toHaveBeenCalledWith({ email: 'new@example.com', role: 'admin', threadIds: [], grantExpiresAt: undefined }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
    expect(await screen.findByRole('status')).toHaveTextContent('new@example.com');
  });

  it('non-owner does not get the admin role option', async () => {
    const api = fakeApi({
      listMembers: vi.fn(async () => ({ members: MEMBERS, currentRole: 'admin' as const, organizationName: 'KANSO' })),
    });
    render(<MembersPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Mời thành viên/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    expect(within(dialog).queryByLabelText(/^Quản trị/)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/chỉ Chủ sở hữu mới cấp được/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Thành viên/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Chỉ xem/)).toBeInTheDocument();
  });

  it('validates email, Escape closes, Tab stays inside the dialog', async () => {
    const api = fakeApi();
    render(<MembersPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: /Mời thành viên/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    const email = within(dialog).getByLabelText('Email người được mời');
    fireEvent.change(email, { target: { value: 'not-an-email' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lời mời' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/email hợp lệ/);
    expect(api.createInvite).not.toHaveBeenCalled();

    const submit = within(dialog).getByRole('button', { name: 'Gửi lời mời' });
    submit.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    // Focus wraps to the first control instead of leaving the dialog.
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('resends and revokes pending invites with confirmation', async () => {
    const api = fakeApi();
    render(<MembersPage api={api} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gửi lại lời mời tới pending@example.com' }));
    await waitFor(() => expect(api.resendInvite).toHaveBeenCalledWith('i1'));

    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi lời mời tới pending@example.com' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thu hồi lời mời?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thu hồi lời mời' }));
    await waitFor(() => expect(api.revokeInvite).toHaveBeenCalledWith('i1'));
  });

  it('expired invites can be resent but not revoked; cards wrap without tables', async () => {
    const { container } = render(<MembersPage api={fakeApi()} />);
    expect(await screen.findByRole('button', { name: 'Gửi lại lời mời tới old@example.com' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Thu hồi lời mời tới old@example.com' })).not.toBeInTheDocument();
    expect(container.querySelector('table')).toBeNull();
    expect(container.querySelector('.flex-wrap')).not.toBeNull();
    expect(container.querySelector('.break-all')).not.toBeNull();
  });

  it('shows a retryable error when loading fails', async () => {
    const api = fakeApi({ listMembers: vi.fn(async () => { throw new Error('boom'); }) });
    render(<MembersPage api={api} />);
    expect(await screen.findByText('Không tải được thành viên')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
  it('search filters members and invites by name/email', async () => {
    render(<MembersPage api={fakeApi()} />);
    expect(await screen.findByText('Owner One')).toBeInTheDocument();
    const search = screen.getByLabelText('Tìm thành viên hoặc lời mời');
    fireEvent.change(search, { target: { value: 'two@example' } });
    expect(screen.queryByText('Owner One')).not.toBeInTheDocument();
    expect(screen.getByText('Participant Two')).toBeInTheDocument();
    expect(screen.queryByText('pending@example.com')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'pending@' } });
    expect(screen.getByText('pending@example.com')).toBeInTheDocument();
    expect(screen.queryByText('Participant Two')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'zzz-no-match' } });
    expect(screen.getByText('Không tìm thấy thành viên nào khớp'))
      .toBeInTheDocument();
    await waitFor(() => expect(search).toHaveValue('zzz-no-match'));
  });
});
