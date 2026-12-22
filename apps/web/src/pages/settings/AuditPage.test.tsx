/**
 * Settings > Nhật ký kiểm toán (S3a): time/actor/action/target
 * only (no outcome, no content, no keyword), exact filters.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityApi, SettingsAuditEntry,
} from '@/lib/identity-api';
import { AuditPage } from './AuditPage';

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
  it('lists time/actor/action/target without outcome or keyword', async () => {
    render(<AuditPage api={fakeApi()} />);
    expect(await screen.findAllByText('allowlist.add')).not.toHaveLength(0);
    expect(screen.getAllByText(/human:user-owner/)).not.toHaveLength(0);
    expect(screen.getAllByText(/allowlist · entry-1/)).not.toHaveLength(0);
    expect(screen.queryByText(/Kết quả|outcome/i)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Tìm|keyword/i))
      .not.toBeInTheDocument();
    expect(screen.getByText(/không chứa nội dung tin nhắn/))
      .toBeInTheDocument();
  });

  it('applies exact filters and clears them', async () => {
    const api = fakeApi();
    render(<AuditPage api={api} />);
    await screen.findAllByText('allowlist.add');
    fireEvent.change(screen.getByLabelText(/Hành động/), {
      target: { value: 'allowlist.add' },
    });
    fireEvent.change(screen.getByLabelText(/Người \/ agent/), {
      target: { value: 'human:user-owner' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lọc nhật ký' }));
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith(expect.objectContaining({
        actor: 'human:user-owner', action: 'allowlist.add',
        limit: 50, offset: 0,
      })));
    fireEvent.click(screen.getByRole('button', { name: 'Xoá bộ lọc' }));
    await waitFor(() => expect(api.listSettingsAudit)
      .toHaveBeenLastCalledWith({ limit: 50, offset: 0 }));
    expect(screen.getByLabelText(/Hành động/)).toHaveValue('');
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
