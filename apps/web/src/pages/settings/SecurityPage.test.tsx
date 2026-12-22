/**
 * Settings > Bảo mật hệ thống (S3a/S3b): default-open allowlist
 * wording (first row closes, last-row removal widens), chốt
 * session policy, read-only kv_ status with no toggle/countdown.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityApi, SettingsAgent, SettingsAllowlistEntry,
  SystemSecurityStatus,
} from '@/lib/identity-api';
import { SecurityPage } from './SecurityPage';

const AGENTS: SettingsAgent[] = [
  {
    id: 'agent-1', handle: 'muse-sender', displayName: null,
    status: 'active', createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'agent-2', handle: 'muse-recipient', displayName: null,
    status: 'active', createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
];
const ENTRY: SettingsAllowlistEntry = {
  id: 'entry-1', senderAgentId: 'agent-1', senderHandle: 'muse-sender',
  recipientAgentId: 'agent-2', recipientHandle: 'muse-recipient',
  senderEntryCount: 1, isLastForSender: true,
  createdAt: '2026-12-22T00:00:00Z',
};
const STATUS: SystemSecurityStatus = {
  sessionPolicy: {
    rememberDeviceDays: 30, totpRequiredRoles: ['owner', 'admin'],
    stepUpFreshMinutes: 5,
  },
  viewerFallback: {
    enabled: false, state: 'disabled', reenableUntil: null,
    readOnly: true,
  },
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listSettingsAllowlist: vi.fn(async () => ({
      data: [ENTRY], total: 1, limit: 50, offset: 0,
    })),
    listSettingsAgents: vi.fn(async () => ({
      data: AGENTS, total: 2, limit: 100, offset: 0,
    })),
    getSystemSecurity: vi.fn(async () => STATUS),
    addSettingsAllowlist: vi.fn(async () => ENTRY),
    removeSettingsAllowlist: vi.fn(async () => ({
      removed: true, senderEntryCount: 0,
    })),
    stepUp: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as IdentityApi;
}

describe('SecurityPage', () => {
  it('shows chốt session policy and read-only kv_ status, no toggle', async () => {
    render(<SecurityPage api={fakeApi()} />);
    expect(await screen.findByText(/khoảng 30 ngày/)).toBeInTheDocument();
    expect(screen.getByText(/TOTP bắt buộc với vai Owner và Admin/))
      .toBeInTheDocument();
    expect(screen.getByText('Đang tắt (còn khôi phục được)'))
      .toBeInTheDocument();
    expect(screen.getByText(/Trạng thái này chỉ để xem/))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bật|Tắt|Thu hồi/ }))
      .not.toBeInTheDocument();
    expect(screen.queryByText(/còn lại|đếm ngược/)).not.toBeInTheDocument();
  });

  it('explains default-open and badges the last row', async () => {
    render(<SecurityPage api={fakeApi()} />);
    expect(await screen.findByText('muse-sender → muse-recipient'))
      .toBeInTheDocument();
    expect(screen.getByText(/mặc định mở/)).toBeInTheDocument();
    expect(screen.getByText('Dòng cuối — xoá sẽ mở rộng'))
      .toBeInTheDocument();
  });

  it('last-row removal confirm says access widens, then removes', async () => {
    const api = fakeApi();
    render(<SecurityPage api={api} />);
    await screen.findByText('muse-sender → muse-recipient');
    fireEvent.click(screen.getByRole('button', {
      name: 'Xoá quyền muse-sender nhắn muse-recipient',
    }));
    expect(await screen.findByText(/quyền rộng hơn, không hẹp hơn/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Xoá dòng' }));
    await waitFor(() => expect(api.removeSettingsAllowlist)
      .toHaveBeenCalledWith('agent-1', 'agent-2'));
    expect(await screen.findByText(/Đã xoá dòng cuối của muse-sender/))
      .toBeInTheDocument();
  });

  it('first-row add warns the list closes before adding', async () => {
    const api = fakeApi({
      listSettingsAllowlist: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    render(<SecurityPage api={api} />);
    await screen.findByText('Chưa có dòng cho phép nào');
    fireEvent.change(screen.getByLabelText(/Agent gửi/), {
      target: { value: 'agent-1' },
    });
    fireEvent.change(screen.getByLabelText(/Agent nhận/), {
      target: { value: 'agent-2' },
    });
    expect(await screen.findByText(/chưa có dòng nào và đang nhắn được/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {
      name: 'Thêm vào danh sách',
    }));
    expect(await screen.findByText('Đóng danh sách của agent gửi?'))
      .toBeInTheDocument();
    expect(api.addSettingsAllowlist).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', {
      name: 'Thêm và đóng danh sách',
    }));
    await waitFor(() => expect(api.addSettingsAllowlist)
      .toHaveBeenCalledWith({
        senderAgentId: 'agent-1', recipientAgentId: 'agent-2',
      }));
  });

  it('error state offers retry', async () => {
    const api = fakeApi({
      listSettingsAllowlist: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    render(<SecurityPage api={api} />);
    expect(await screen.findByText('Không tải được Bảo mật hệ thống'))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' }))
      .toBeInTheDocument();
  });
});
