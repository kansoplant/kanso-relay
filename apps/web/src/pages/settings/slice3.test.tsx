import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConversationHeader, PeopleButton } from '@/components/shared/conversation-header';
import { ThreadViewersPanel } from '@/components/shared/thread-viewers-panel';
import type {
  HumanGrant, IdentityApi, Member, ThreadOption, ThreadViewer,
} from '@/lib/identity-api';
import { InviteDialog, type InviteDialogProps } from './InviteDialog';
import { StepUpDialog } from './StepUpDialog';
import { useStepUpCoordinator } from './use-step-up-coordinator';
import { MemberDetailDialog } from './MemberDetailDrawer';
import { ThreadPicker } from './ThreadPicker';

const THREADS: ThreadOption[] = [
  { id: 't1', kind: 'dm', title: 'Hanah, Peter', memberCount: 2, members: [], updatedAt: '2026-12-19T00:00:00Z' },
  { id: 't2', kind: 'group', title: 'Nhóm Komorebi', memberCount: 3, members: [], updatedAt: '2026-12-18T00:00:00Z' },
];

function baseApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({ members: [], currentRole: 'owner' as const, organizationName: 'KANSO' })),
    listInvites: vi.fn(async () => []),
    createInvite: vi.fn(async (body) => ({ id: 'i9', status: 'pending' as const, expiresAt: null, createdAt: null, ...body })),
    resendInvite: vi.fn(async () => undefined),
    revokeInvite: vi.fn(async () => undefined),
    previewInvite: vi.fn(async () => ({ organizationName: null, organizationId: 'org-1', role: 'participant' as const, email: null, emailMasked: null, expiresAt: null, googleAvailable: false })),
    acceptInvite: vi.fn(async () => ({ accepted: true, organizationId: 'org-1', role: 'participant' as const, grantCount: 0, signedIn: true, redirectTo: '/' })),
    startGoogleAccept: vi.fn(async () => undefined),
    completeGoogleAccept: vi.fn(async () => ({ accepted: true, organizationId: 'org-1', role: 'participant' as const, grantCount: 0, signedIn: null, redirectTo: '/' })),
    listGrantThreads: vi.fn(async (q) => {
      const rows = THREADS.filter((t) =>
        (!q.query || t.title.toLowerCase().includes(q.query.toLowerCase())) &&
        (!q.kind || q.kind === 'all' || t.kind === q.kind));
      const offset = q.offset ?? 0;
      const limit = q.limit ?? 20;
      return { threads: rows.slice(offset, offset + limit), total: rows.length, limit, offset };
    }),
    ...overrides,
  };
}

function PickerHarness({ api, max, disabledIds }: {
  api: IdentityApi; max?: number; disabledIds?: Set<string>;
}) {
  const [selected, setSelected] = useState<Map<string, ThreadOption>>(new Map());
  const stepUp = useStepUpCoordinator(api.stepUp ? {
    stepUp: (code, method) => api.stepUp!(code, method),
    confirmSensitive: api.confirmSensitive
      ? (c, m, a, d) => api.confirmSensitive!(c, m, a, d) : undefined,
  } : undefined);
  return (
    <>
      <ThreadPicker api={api} stepUp={stepUp} selected={selected}
        onChange={setSelected} max={max} disabledIds={disabledIds} required />
      <StepUpDialog open={stepUp.open} onClose={stepUp.cancel}
        onSubmit={stepUp.submit} />
    </>
  );
}

/** InviteDialog with its own coordinator + dialog, as MembersPage wires it. */
function InviteHarness(props: Omit<InviteDialogProps, 'stepUp'>) {
  const stepUp = useStepUpCoordinator(props.api?.stepUp ? {
    stepUp: (code, method) => props.api!.stepUp!(code, method),
    confirmSensitive: props.api.confirmSensitive
      ? (c, m, a, d) => props.api!.confirmSensitive!(c, m, a, d)
      : undefined,
  } : undefined);
  return (
    <>
      <InviteDialog {...props} stepUp={stepUp} />
      <StepUpDialog open={stepUp.open} onClose={stepUp.cancel}
        onSubmit={stepUp.submit} />
    </>
  );
}

describe('Slice 3 thread picker', () => {
  it('server search/filter, selection chips survive, disabled already-granted, 44px rows', async () => {
    const api = baseApi();
    const { container } = render(
      <PickerHarness api={api} disabledIds={new Set(['t2'])} />);
    const first = await screen.findByLabelText('Chọn hội thoại Hanah, Peter');
    expect(first.closest('label')?.className).toContain('min-h-11');
    fireEvent.click(first);
    expect(await screen.findByRole('button', { name: 'Bỏ chọn Hanah, Peter' }))
      .toBeInTheDocument();
    expect(screen.getByLabelText('Chọn hội thoại Nhóm Komorebi')).toBeDisabled();
    expect(screen.getByText(/Đã có quyền/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Tìm hội thoại'),
      { target: { value: 'komorebi' } });
    await waitFor(() => expect(api.listGrantThreads).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'komorebi' })));
    expect(screen.getByRole('button', { name: 'Bỏ chọn Hanah, Peter' }))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    await waitFor(() => expect(api.listGrantThreads).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'group' })));
    expect(container.querySelector('table')).toBeNull();
  });

  it('paginates with load-more and enforces max', async () => {
    const many = Array.from({ length: 25 }, (_, i): ThreadOption => ({
      id: `t${i}`, kind: 'dm', title: `Thread ${i}`, memberCount: 2,
      members: [], updatedAt: '2026-12-19T00:00:00Z',
    }));
    const api = baseApi({
      listGrantThreads: vi.fn(async (q) => ({
        threads: many.slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 20)),
        total: many.length, limit: q.limit ?? 20, offset: q.offset ?? 0,
      })),
    });
    render(<PickerHarness api={api} max={1} />);
    fireEvent.click(await screen.findByLabelText('Chọn hội thoại Thread 0'));
    fireEvent.click(screen.getByLabelText('Chọn hội thoại Thread 1'));
    expect(screen.getByText('Đã chọn 1/1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Tải thêm/ }));
    expect(await screen.findByLabelText('Chọn hội thoại Thread 24'))
      .toBeInTheDocument();
  });
});

describe('Slice 3 invite dialog', () => {
  it('monitor requires a selected thread and sends grant expiry', async () => {
    const onInvite = vi.fn(async () => true);
    render(<InviteHarness open canInviteAdmin canPreassignGrants api={baseApi()}
      onClose={() => undefined} onInvite={onInvite} />);
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    fireEvent.change(within(dialog).getByLabelText('Email người được mời'),
      { target: { value: 'mon@example.com' } });
    fireEvent.change(within(dialog).getByLabelText('Vai trò'),
      { target: { value: 'monitor' } });
    expect(within(dialog).getByRole('button', { name: 'Gửi lời mời' }))
      .toBeDisabled();
    fireEvent.click(await within(dialog)
      .findByLabelText('Chọn hội thoại Hanah, Peter'));
    expect(within(dialog).getByLabelText('Hạn quyền xem')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gửi lời mời' }));
    await waitFor(() => expect(onInvite).toHaveBeenCalledWith(
      'mon@example.com', 'monitor', ['t1'], expect.any(String)));
  });

  it('admin cannot invite monitor (Owner-only grants until ADR-0023)', async () => {
    render(<InviteHarness open canInviteAdmin={false} canPreassignGrants={false}
      api={baseApi()} onClose={() => undefined}
      onInvite={vi.fn(async () => true)} />);
    const dialog = await screen.findByRole('dialog', { name: 'Mời thành viên' });
    const roleSelect = within(dialog).getByLabelText('Vai trò') as HTMLSelectElement;
    expect(roleSelect.querySelector('option[value="monitor"]')).toBeDisabled();
    expect(roleSelect.querySelector('option[value="admin"]')).toBeNull();
    expect(roleSelect.querySelector('option[value="monitor"]')?.textContent)
      .toMatch(/chỉ Chủ sở hữu mời được kèm quyền xem/);
    expect(within(dialog).queryByLabelText('Tìm hội thoại')).not.toBeInTheDocument();
  });
});

const MONITOR: Member = {
  id: 'u2', name: 'Monitor Two', email: 'mon@example.com', role: 'monitor',
  status: 'active', joinedAt: '2026-12-02T00:00:00Z', isSelf: false,
  providers: ['google'], totpVerified: true,
};
const GRANT: HumanGrant = {
  id: 'g1', userId: 'u2', threadId: 't1', threadTitle: 'Hanah, Peter',
  threadKind: 'dm', grantedByUserId: 'u1', reason: 'Quan sát vận hành',
  expiresAt: '2027-01-01T00:00:00Z', revokedAt: null,
  createdAt: '2026-12-19T00:00:00Z', active: true,
};

describe('Slice 3 member detail', () => {
  it('warns on last grant revoke and sends acknowledgement', async () => {
    const revokeGrant = vi.fn(async () => ({ grant: GRANT, lastGrantRevoked: true }));
    const api = baseApi({
      listMemberGrants: vi.fn(async () => [GRANT]),
      revokeGrant,
    });
    render(<MemberDetailDialog api={api} member={MONITOR} currentRole="owner"
      canManageGrants onClose={() => undefined}
      onChanged={vi.fn(async () => undefined)} />);
    const dialog = await screen.findByRole('dialog',
      { name: 'Chi tiết thành viên' });
    // Centred modal on sm+, bottom sheet below — no slide-over.
    expect(dialog.className).toContain('max-w-[672px]');
    expect(dialog.className).toContain('rounded-t-[var(--radius-lg)]');
    expect(dialog.className).not.toContain('sm:h-full');
    expect(within(dialog).getByLabelText('Vai trò mới')).toHaveValue('monitor');
    expect(within(dialog).getByRole('button', { name: 'Lưu' })).toBeDisabled();
    // Grant reason is a tooltip note, not inline row text.
    expect(within(dialog).queryByText('Quan sát vận hành'))
      .not.toBeInTheDocument();
    fireEvent.click(await within(dialog).findByRole('button',
      { name: 'Lý do cấp quyền xem Hanah, Peter' }));
    expect(within(dialog).getByRole('tooltip'))
      .toHaveTextContent('Quan sát vận hành');
    expect(within(dialog).getByRole('button',
      { name: 'Thu hồi mọi phiên đăng nhập' }).className)
      .toContain('bg-[var(--status-error-bg)]');
    fireEvent.click(await screen.findByRole('button',
      { name: 'Thu hồi quyền xem Hanah, Peter' }));
    const confirm = await screen.findByRole('dialog',
      { name: 'Thu hồi quyền xem cuối cùng?' });
    expect(within(confirm).getByText(/duy nhất vai trò Chỉ xem này xem được/))
      .toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Thu hồi quyền' }));
    await waitFor(() => expect(revokeGrant).toHaveBeenCalledWith(
      'u2', 'g1', expect.objectContaining({ acknowledgeLastGrant: true })));
  });

  it('role/lock/session controls hidden for participant caller', async () => {
    const api = baseApi({ listMemberGrants: vi.fn(async () => [GRANT]) });
    render(<MemberDetailDialog api={api} member={MONITOR}
      currentRole="participant" canManageGrants={false}
      onClose={() => undefined} onChanged={vi.fn(async () => undefined)} />);
    expect(await screen.findByText('Hanah, Peter')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Khóa tài khoản' }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cấp quyền xem' }))
      .not.toBeInTheDocument();
  });
});

describe('Slice 3 monitor header + viewers', () => {
  it('people button only when action supplied; messages header has none', () => {
    const onAdd = vi.fn();
    const { rerender } = render(
      <ConversationHeader title="Hanah, Peter" subtitle="Monitor · Chỉ xem"
        railOpen={false} onOpenRail={() => undefined}
        actions={<PeopleButton label="Thêm người quan sát" onClick={onAdd} />} />);
    const people = screen.getByRole('button', { name: 'Thêm người quan sát' });
    expect(people.className).toContain('min-h-11');
    fireEvent.click(people);
    expect(onAdd).toHaveBeenCalledOnce();
    rerender(
      <ConversationHeader title="Hanah, Peter" subtitle="Messages"
        railOpen={false} onOpenRail={() => undefined} />);
    expect(screen.queryByRole('button', { name: /người quan sát|thêm thành viên/i }))
      .not.toBeInTheDocument();
  });

  it('viewers panel lists observers separately and revokes in place', async () => {
    const viewer: ThreadViewer = {
      ...GRANT, email: 'mon@example.com', displayName: 'Monitor Two',
      role: 'monitor',
    };
    const revokeGrant = vi.fn(async () => ({ grant: GRANT, lastGrantRevoked: true }));
    const onChanged = vi.fn(async () => undefined);
    render(<ThreadViewersPanel api={baseApi({ revokeGrant })}
      viewers={[viewer]} canManageViewers loading={false} error={null}
      onChanged={onChanged} onAdd={() => undefined} />);
    expect(screen.getByText(/Người quan sát · Monitor \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/Chủ sở hữu xem mọi cuộc agent–agent/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',
      { name: 'Thu hồi quyền xem của Monitor Two' }));
    const confirm = await screen.findByRole('dialog', { name: 'Thu hồi quyền xem?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Thu hồi quyền' }));
    await waitFor(() => expect(revokeGrant).toHaveBeenCalled());
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });
});
