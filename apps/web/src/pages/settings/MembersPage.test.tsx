import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MembersPage } from './MembersPage';
import type { IdentityApi, Invite, Member } from '@/lib/identity-api';

const MEMBERS: Member[] = [
  { id: 'u1', name: 'Owner One', email: 'owner@example.com', role: 'owner', status: 'active', joinedAt: '2026-12-01T00:00:00Z', isSelf: true },
  { id: 'u2', name: 'Participant Two', email: 'two@example.com', role: 'participant', status: 'locked', joinedAt: '2026-12-02T00:00:00Z', isSelf: false },
  { id: 'u3', name: 'Hà Trần', email: 'ha@example.com', role: 'monitor', joinedAt: '2026-12-03T00:00:00Z', isSelf: false },
];
const INVITES: Invite[] = [
  { id: 'i1', email: 'pending@example.com', role: 'monitor', status: 'pending', expiresAt: '2999-01-01T00:00:00Z', createdAt: '2026-12-20T00:00:00Z', grantThreadIds: ['t1', 't2'] },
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

describe('MembersPage (Settings > Members, Owner reference 2026-12-26)', () => {
  it('compact header, segmented counts; table + cards; status always shown', async () => {
    const { container } = render(<MembersPage api={fakeApi()} />);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    // Compact header: visible "+ Mời", full name kept for a11y.
    const inviteButton = screen.getByRole('button', { name: 'Mời thành viên' });
    expect(inviteButton).toHaveTextContent('Mời');
    expect(inviteButton).not.toHaveTextContent('Mời thành viên');
    const listTab = screen.getByRole('tab', { name: /Thành viên \(3\)/ });
    const inviteTab = screen.getByRole('tab', { name: /Lời mời \(2\)/ });
    expect(listTab).toHaveAttribute('aria-selected', 'true');
    // Desktop table in a radius-12 card, no fake columns.
    expect(container.querySelector('table')).not.toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Thành viên' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Phòng ban/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Đăng nhập gần nhất/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('Đang hoạt động').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Bị khóa').length).toBeGreaterThan(0);
    // Desktop "Quản lý" + mobile card ⋮ menu open the same detail.
    expect(screen.getAllByRole('button', { name: 'Chi tiết thành viên Participant Two' }).length)
      .toBeGreaterThanOrEqual(2);
    // Invites live in their own panel.
    expect(screen.queryByText('pending@example.com')).not.toBeInTheDocument();
    fireEvent.click(inviteTab);
    expect((await screen.findAllByText('pending@example.com')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('2 hội thoại').length).toBeGreaterThan(0);
    expect(screen.queryByText('done@example.com')).not.toBeInTheDocument();
  });

  it('owner can invite an admin via role select; 512 dialog traps and returns focus', async () => {
    const api = fakeApi();
    render(<MembersPage api={api} />);
    const opener = await screen.findByRole('button', { name: /Mời thành viên/ });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    expect(dialog.className).toContain('max-w-[512px]');
    expect(dialog.className).toContain('rounded-[var(--radius-md)]');
    const email = within(dialog).getByLabelText('Email người được mời');
    expect(email).toHaveFocus();
    const role = within(dialog).getByLabelText('Vai trò') as HTMLSelectElement;
    expect(role.querySelector('option[value="admin"]')).not.toBeNull();

    fireEvent.change(email, { target: { value: 'New@Example.com' } });
    fireEvent.change(role, { target: { value: 'admin' } });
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
    const role = within(dialog).getByLabelText('Vai trò') as HTMLSelectElement;
    expect(role.querySelector('option[value="admin"]')).toBeNull();
    expect(role.querySelector('option[value="monitor"]')).toBeDisabled();
    expect(within(dialog).getByText(/chỉ Chủ sở hữu mới cấp được/)).toBeInTheDocument();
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
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('resends and revokes pending invites with confirmation', async () => {
    const api = fakeApi();
    render(<MembersPage api={api} />);
    await screen.findAllByText('Owner One');
    fireEvent.click(screen.getByRole('tab', { name: /Lời mời/ }));
    fireEvent.click((await screen.findAllByRole('button',
      { name: 'Gửi lại lời mời tới pending@example.com' }))[0]);
    await waitFor(() => expect(api.resendInvite).toHaveBeenCalledWith('i1'));

    fireEvent.click(screen.getAllByRole('button',
      { name: 'Thu hồi lời mời tới pending@example.com' })[0]);
    const dialog = await screen.findByRole('dialog', { name: 'Thu hồi lời mời?' });
    expect(dialog.className).toContain('max-w-[448px]');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thu hồi lời mời' }));
    await waitFor(() => expect(api.revokeInvite).toHaveBeenCalledWith('i1'));
  });

  it('expired invites can be resent but not revoked', async () => {
    render(<MembersPage api={fakeApi()} />);
    await screen.findAllByText('Owner One');
    fireEvent.click(screen.getByRole('tab', { name: /Lời mời/ }));
    expect((await screen.findAllByRole('button',
      { name: 'Gửi lại lời mời tới old@example.com' })).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button',
      { name: 'Thu hồi lời mời tới old@example.com' })).not.toBeInTheDocument();
  });

  it('shows a retryable error when loading fails', async () => {
    const api = fakeApi({ listMembers: vi.fn(async () => { throw new Error('boom'); }) });
    render(<MembersPage api={api} />);
    expect(await screen.findByText('Không tải được thành viên')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('search is diacritic-insensitive; advanced-filter panel holds role/status', async () => {
    render(<MembersPage api={fakeApi()} />);
    await screen.findAllByText('Owner One');
    // Role/status live in the panel behind the filter icon button.
    expect(screen.queryByLabelText('Lọc theo vai trò')).not.toBeInTheDocument();
    const filterButton = screen.getByRole('button', { name: 'Bộ lọc nâng cao' });
    expect(filterButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(filterButton);
    expect(filterButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Lọc theo vai trò')).toBeInTheDocument();
    expect(screen.getByLabelText('Lọc theo trạng thái')).toBeInTheDocument();
    const search = screen.getByLabelText('Tìm thành viên');
    fireEvent.change(search, { target: { value: 'ha tran' } });
    expect(screen.getAllByText('Hà Trần').length).toBeGreaterThan(0);
    expect(screen.queryByText('Owner One')).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Lọc theo vai trò'),
      { target: { value: 'participant' } });
    expect(screen.getAllByText('Participant Two').length).toBeGreaterThan(0);
    expect(screen.queryByText('Hà Trần')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Lọc theo trạng thái'),
      { target: { value: 'active' } });
    expect(screen.getAllByText(/Không tìm thấy thành viên nào khớp/).length)
      .toBeGreaterThan(0);
    fireEvent.change(screen.getByLabelText('Lọc theo trạng thái'),
      { target: { value: 'locked' } });
    expect(screen.getAllByText('Participant Two').length).toBeGreaterThan(0);
    // Active filters are announced on the icon button, and the
    // panel can clear them in one tap.
    expect(screen.getByRole('button',
      { name: /Bộ lọc nâng cao, đang áp dụng 2 bộ lọc/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa bộ lọc' }));
    expect(screen.getAllByText('Owner One').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Bộ lọc nâng cao' }))
      .toBeInTheDocument();
    // Closing the panel hides the selects again.
    fireEvent.click(screen.getByRole('button', { name: 'Bộ lọc nâng cao' }));
    expect(screen.queryByLabelText('Lọc theo vai trò')).not.toBeInTheDocument();
  });

  it('arrow keys move between sub-tabs', async () => {
    render(<MembersPage api={fakeApi()} />);
    await screen.findAllByText('Owner One');
    const listTab = screen.getByRole('tab', { name: /Thành viên \(3\)/ });
    listTab.focus();
    fireEvent.keyDown(listTab, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: /Lời mời/ }))
      .toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /Lời mời/ }));
  });
});
