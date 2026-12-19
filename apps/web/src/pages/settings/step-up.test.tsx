import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MembersPage } from './MembersPage';
import type { HumanGrant, IdentityApi, Member } from '@/lib/identity-api';

const MEMBERS: Member[] = [
  { id: 'u1', name: 'Owner One', email: 'owner@example.com', role: 'owner', joinedAt: '2026-12-01T00:00:00Z', isSelf: true },
  { id: 'u2', name: 'Monitor Two', email: 'mon@example.com', role: 'monitor', status: 'active', joinedAt: '2026-12-02T00:00:00Z', isSelf: false },
];
const GRANT: HumanGrant = {
  id: 'g1', userId: 'u2', threadId: 't1', threadTitle: 'Hanah, Peter',
  threadKind: 'dm', grantedByUserId: 'u1', reason: 'Quan sát vận hành',
  expiresAt: '2027-01-01T00:00:00Z', revokedAt: null,
  createdAt: '2026-12-19T00:00:00Z', active: true,
};

function stepUpError(): Error {
  return Object.assign(new Error('step up required'), {
    details: { identityCode: 'step_up_required' },
  });
}

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({ members: MEMBERS, currentRole: 'owner' as const, organizationName: 'KANSO' })),
    listInvites: vi.fn(async () => []),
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
    getCapabilities: vi.fn(async () => ({
      role: 'owner' as const, canManageMembers: true, canInviteAdmin: true,
      canManageGrants: true, delegatedGrantAdmin: false,
    })),
    stepUp: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function submitStepUpCode(code = '123456') {
  const dialog = await screen.findByRole('dialog', { name: 'Xác nhận lại danh tính' });
  fireEvent.change(within(dialog).getByLabelText('Mã xác thực hai lớp'),
    { target: { value: code } });
  // The coordinator retries the parked call after submit resolves;
  // flush that chain inside act.
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
  });
  return dialog;
}

describe('Members step-up coordinator', () => {
  it('initial load step-up: dialog opens, code retries load exactly once, members render', async () => {
    let attempts = 0;
    const listMembers = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw stepUpError();
      return { members: MEMBERS, currentRole: 'owner' as const, organizationName: 'KANSO' };
    });
    const api = fakeApi({ listMembers });
    render(<MembersPage api={api} />);

    await submitStepUpCode();
    expect(await screen.findByText('Owner One')).toBeInTheDocument();
    expect(screen.getByText('Monitor Two')).toBeInTheDocument();
    expect(api.stepUp).toHaveBeenCalledTimes(1);
    expect(api.stepUp).toHaveBeenCalledWith('123456');
    expect(listMembers).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(
      screen.queryByRole('dialog', { name: 'Xác nhận lại danh tính' }),
    ).not.toBeInTheDocument());
  });

  it('member detail grants load step-up retries exactly once via shared coordinator', async () => {
    let attempts = 0;
    const listMemberGrants = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw stepUpError();
      return [GRANT];
    });
    const api = fakeApi({ listMemberGrants });
    render(<MembersPage api={api} />);

    fireEvent.click(await screen.findByRole('button',
      { name: 'Chi tiết thành viên Monitor Two' }));
    await submitStepUpCode();
    expect(await screen.findByText('Hanah, Peter')).toBeInTheDocument();
    expect(api.stepUp).toHaveBeenCalledTimes(1);
    expect(listMemberGrants).toHaveBeenCalledTimes(2);
  });

  it('retry failing step-up again surfaces the error and does not loop', async () => {
    const listMembers = vi.fn(async () => { throw stepUpError(); });
    const api = fakeApi({ listMembers });
    render(<MembersPage api={api} />);

    await submitStepUpCode();
    expect(await screen.findByText('Không tải được thành viên')).toBeInTheDocument();
    expect(screen.getByText(/Cần xác nhận lại bằng mã xác thực hai lớp/))
      .toBeInTheDocument();
    expect(api.stepUp).toHaveBeenCalledTimes(1);
    expect(listMembers).toHaveBeenCalledTimes(2);
    // No second dialog: the retry error surfaced instead of looping.
    expect(screen.queryByRole('dialog', { name: 'Xác nhận lại danh tính' }))
      .not.toBeInTheDocument();
  });

  it('cancelling step-up clears the pending load and surfaces the error', async () => {
    let attempts = 0;
    const listMembers = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw stepUpError();
      return { members: MEMBERS, currentRole: 'owner' as const, organizationName: 'KANSO' };
    });
    const api = fakeApi({ listMembers });
    render(<MembersPage api={api} />);

    const dialog = await screen.findByRole('dialog', { name: 'Xác nhận lại danh tính' });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Huỷ' }));
    });
    expect(await screen.findByText('Không tải được thành viên')).toBeInTheDocument();
    expect(api.stepUp).not.toHaveBeenCalled();
    expect(listMembers).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(
      screen.queryByRole('dialog', { name: 'Xác nhận lại danh tính' }),
    ).not.toBeInTheDocument());
  });
});
