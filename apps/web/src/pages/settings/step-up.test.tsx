import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MembersPage } from './MembersPage';
import type {
  HumanGrant, IdentityApi, Member, ThreadOption,
} from '@/lib/identity-api';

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

/**
 * 25 threads; the initial page (offset 0) succeeds, the first
 * load-more (offset 20) fails step_up_required (proof expired
 * mid-paging), the retry succeeds.
 */
function expiringPickerApi(overrides: Partial<IdentityApi> = {}) {
  const many = Array.from({ length: 25 }, (_, i): ThreadOption => ({
    id: `t${i}`, kind: 'dm', title: `Thread ${i}`, memberCount: 2,
    members: [], updatedAt: '2026-12-19T00:00:00Z',
  }));
  let loadMoreAttempts = 0;
  const listGrantThreads = vi.fn(async (q) => {
    const offset = q.offset ?? 0;
    if (offset > 0) {
      loadMoreAttempts += 1;
      if (loadMoreAttempts === 1) throw stepUpError();
    }
    return {
      threads: many.slice(offset, offset + (q.limit ?? 20)),
      total: many.length, limit: q.limit ?? 20, offset,
    };
  });
  return { api: fakeApi({ listGrantThreads, ...overrides }), listGrantThreads };
}

/** After submitting the code: page 2 appended exactly once. */
async function expectLoadMoreAppendedOnce(
  api: IdentityApi,
  listGrantThreads: ReturnType<typeof expiringPickerApi>['listGrantThreads'],
) {
  expect(await screen.findByLabelText('Chọn hội thoại Thread 24'))
    .toBeInTheDocument();
  // Appended once: no duplicated rows from the parked retry.
  expect(screen.getAllByLabelText('Chọn hội thoại Thread 20')).toHaveLength(1);
  expect(screen.getAllByLabelText('Chọn hội thoại Thread 24')).toHaveLength(1);
  expect(screen.getAllByLabelText('Chọn hội thoại Thread 0')).toHaveLength(1);
  // Initial page once, load-more failed once + retried once.
  expect(listGrantThreads.mock.calls.map(([q]) => q.offset))
    .toEqual([0, 20, 20]);
  expect(api.stepUp).toHaveBeenCalledTimes(1);
  expect(api.stepUp).toHaveBeenCalledWith('123456', 'totp');
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: 'Xác nhận lại danh tính' }),
  ).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: /Tải thêm/ }))
    .not.toBeInTheDocument();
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
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Monitor Two').length).toBeGreaterThan(0);
    expect(api.stepUp).toHaveBeenCalledTimes(1);
    expect(api.stepUp).toHaveBeenCalledWith('123456', 'totp');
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

    fireEvent.click((await screen.findAllByRole('button',
      { name: 'Chi tiết thành viên Monitor Two' }))[0]);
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
      fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    });
    expect(await screen.findByText('Không tải được thành viên')).toBeInTheDocument();
    expect(api.stepUp).not.toHaveBeenCalled();
    expect(listMembers).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(
      screen.queryByRole('dialog', { name: 'Xác nhận lại danh tính' }),
    ).not.toBeInTheDocument());
  });
  it('invite thread picker load-more step-up retries via shared coordinator, appends once', async () => {
    const { api, listGrantThreads } = expiringPickerApi();
    render(<MembersPage api={api} />);

    fireEvent.click(await screen.findByRole('button',
      { name: 'Mời thành viên' }));
    // Initial page loads fine (proof still fresh).
    expect(await screen.findByLabelText('Chọn hội thoại Thread 0'))
      .toBeInTheDocument();
    expect(listGrantThreads).toHaveBeenCalledTimes(1);
    // Proof expires on load-more: shared dialog opens, code retries.
    fireEvent.click(screen.getByRole('button', { name: /Tải thêm \(20\/25\)/ }));
    await submitStepUpCode();
    await expectLoadMoreAppendedOnce(api, listGrantThreads);
  });

  it('member grants thread picker load-more step-up retries via shared coordinator, appends once', async () => {
    const { api, listGrantThreads } = expiringPickerApi({
      listMemberGrants: vi.fn(async () => []),
    });
    render(<MembersPage api={api} />);

    fireEvent.click((await screen.findAllByRole('button',
      { name: 'Chi tiết thành viên Monitor Two' }))[0]);
    fireEvent.click(await screen.findByRole('button',
      { name: 'Cấp quyền xem' }));
    expect(await screen.findByLabelText('Chọn hội thoại Thread 0'))
      .toBeInTheDocument();
    expect(listGrantThreads).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /Tải thêm \(20\/25\)/ }));
    await submitStepUpCode();
    await expectLoadMoreAppendedOnce(api, listGrantThreads);
  });
});
