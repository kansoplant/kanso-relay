/**
 * Settings > Nhật ký kiểm toán (visual S3, plan mục 4):
 * compact main filter (client search over loaded rows, exact
 * action, Hôm nay/7/30 ngày preset as half-open local range),
 * advanced exact filters on demand, Vietnamese action label
 * with raw code kept, no outcome column or fake counts.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityApi, SettingsAuditEntry,
} from '@/lib/identity-api';
import { AuditPage } from './AuditPage';
import { auditPresetRange } from './audit-helpers';

const ROW: SettingsAuditEntry = {
  id: 'audit-1', createdAt: '2026-12-22T01:00:00Z',
  actor: 'human:user-owner', action: 'allowlist.add',
  targetType: 'allowlist', targetId: 'entry-1',
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listSettingsAudit: vi.fn(async () => ({
      data: [ROW], total: 1, limit: 50, offset: 0,
    })),
    stepUp: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as IdentityApi;
}

describe('AuditPage', () => {
  it('lists translated action with raw code, no outcome/counts', async () => {
    render(<AuditPage api={fakeApi()} />);
    expect(await screen.findAllByText('Thêm dòng danh sách cho phép'))
      .not.toHaveLength(0);
    expect(screen.getAllByText(/allowlist\.add/)).not.toHaveLength(0);
    expect(screen.getAllByText(/human:user-owner/)).not.toHaveLength(0);
    expect(screen.getAllByText(/allowlist · entry-1/)).not.toHaveLength(0);
    expect(screen.queryByText(/Kết quả|outcome|^\d+ hôm nay$/i))
      .not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('Tìm trong dữ liệu đã tải'))
      .toBeInTheDocument();
    expect(screen.getByText(/không chứa nội dung tin nhắn/))
      .toBeInTheDocument();
    // Advanced fields stay closed until asked for.
    expect(screen.queryByLabelText(/khớp chính xác/))
      .not.toBeInTheDocument();
  });

  it('defaults to the 7-day half-open preset range', async () => {
    const api = fakeApi();
    render(<AuditPage api={api} />);
    await screen.findAllByText('Thêm dòng danh sách cho phép');
    const range = auditPresetRange('7d');
    expect(api.listSettingsAudit).toHaveBeenLastCalledWith({
      limit: 50, offset: 0, from: range.from, to: range.to,
    });
    expect(range.to).not.toContain('23:59:59');
  });

  it('preset and action selects refetch with exact server filters', async () => {
    const api = fakeApi();
    render(<AuditPage api={api} />);
    await screen.findAllByText('Thêm dòng danh sách cho phép');
    fireEvent.change(screen.getByLabelText('Khoảng thời gian'), {
      target: { value: 'today' },
    });
    const today = auditPresetRange('today');
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith({
        limit: 50, offset: 0, from: today.from, to: today.to,
      }));
    fireEvent.change(screen.getByLabelText('Loại hành động'), {
      target: { value: 'allowlist.add' },
    });
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'allowlist.add', from: today.from, to: today.to,
      })));
  });

  it('advanced panel sends exact fields and local datetimes as UTC', async () => {
    const api = fakeApi();
    render(<AuditPage api={api} />);
    await screen.findAllByText('Thêm dòng danh sách cho phép');
    fireEvent.click(screen.getByRole('button', { name: 'Lọc nâng cao' }));
    fireEvent.change(
      screen.getByLabelText(/Người \/ agent thực hiện/), {
        target: { value: 'human:user-owner' },
      });
    fireEvent.change(screen.getByLabelText(/Mã hành động/), {
      target: { value: 'allowlist.add' },
    });
    fireEvent.change(screen.getByLabelText(/Từ thời điểm/), {
      target: { value: '2026-12-20T00:00' },
    });
    fireEvent.change(screen.getByLabelText(/Đến trước thời điểm/), {
      target: { value: '2026-12-21T00:00' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: 'Áp dụng lọc nâng cao' }));
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith({
        limit: 50, offset: 0,
        actor: 'human:user-owner', action: 'allowlist.add',
        from: new Date('2026-12-20T00:00').toISOString(),
        to: new Date('2026-12-21T00:00').toISOString(),
      }));
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }));
    const range = auditPresetRange('7d');
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith({
        limit: 50, offset: 0, from: range.from, to: range.to,
      }));
  });

  it('load-more past local midnight keeps the applied range snapshot',
    async () => {
      // Regression (Codex P2, PR #86): the preset range used
      // to be re-derived per page, so loading more after
      // 00:01 shifted from/to by a day while the offset
      // stayed, skipping or duplicating rows.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        vi.setSystemTime(new Date(2026, 11, 24, 23, 59));
        const row2 = { ...ROW, id: 'audit-2', targetId: 'entry-2' };
        const list = vi.fn(async (filters: { offset: number }) => ({
          data: filters.offset === 0 ? [ROW] : [row2],
          total: 2, limit: 50, offset: filters.offset,
        }));
        const api = fakeApi({
          listSettingsAudit: list as IdentityApi['listSettingsAudit'],
        });
        render(<AuditPage api={api} />);
        await screen.findAllByText('Thêm dòng danh sách cho phép');
        const first = list.mock.calls[0][0] as unknown as
          { from: string; to: string; offset: number };
        expect(first.offset).toBe(0);
        vi.setSystemTime(new Date(2026, 11, 25, 0, 1));
        fireEvent.click(
          screen.getAllByRole('button', { name: /Tải thêm/ })[0]);
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        const second = list.mock.calls[1][0] as unknown as
          { from: string; to: string; offset: number };
        expect(second.offset).toBe(1);
        expect(second.from).toBe(first.from);
        expect(second.to).toBe(first.to);
        expect(await screen.findAllByText(/allowlist · entry-2/))
          .not.toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

  it('client search filters loaded rows without an API call', async () => {
    const api = fakeApi();
    render(<AuditPage api={api} />);
    await screen.findAllByText('Thêm dòng danh sách cho phép');
    const calls = (api.listSettingsAudit as ReturnType<typeof vi.fn>)
      .mock.calls.length;
    fireEvent.change(
      screen.getByPlaceholderText('Tìm trong dữ liệu đã tải'), {
        target: { value: 'không khớp gì' },
      });
    expect(await screen.findAllByText(
      'Không có dòng nào khớp trong dữ liệu đã tải.'))
      .not.toHaveLength(0);
    expect((api.listSettingsAudit as ReturnType<typeof vi.fn>)
      .mock.calls.length).toBe(calls);
  });

  it('empty and error states', async () => {
    const empty = fakeApi({
      listSettingsAudit: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    const { unmount } = render(<AuditPage api={empty} />);
    expect(await screen.findByText('Không có dòng nhật ký nào khớp'))
      .toBeInTheDocument();
    unmount();
    const broken = fakeApi({
      listSettingsAudit: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    render(<AuditPage api={broken} />);
    expect(await screen.findByText('Không tải được Nhật ký kiểm toán'))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' }))
      .toBeInTheDocument();
  });
});
