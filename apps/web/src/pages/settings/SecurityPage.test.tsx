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
    id: 'agent-1', handle: 'muse-sender', displayName: null, title: null,
    status: 'active', activeTokenCount: 1, createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  },
  {
    id: 'agent-2', handle: 'muse-recipient', displayName: null, title: null,
    status: 'active', activeTokenCount: 1, createdAt: '2026-12-01T00:00:00Z',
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
    idleLockMinutes: 60, sensitiveConfirmationMinutes: 2,
  },
  viewerFallback: {
    enabled: false, state: 'disabled', reenableUntil: null,
    readOnly: true,
  },
};

type AllowlistQuery = {
  senderAgentId?: string; recipientAgentId?: string;
  limit?: number; offset?: number;
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listSettingsAllowlist: vi.fn(async (page?: AllowlistQuery) => {
      const senderCounts = [
        { senderAgentId: 'agent-1', senderEntryCount: 1 },
      ];
      if (page?.recipientAgentId) {
        const hit = page.senderAgentId === 'agent-1' &&
          page.recipientAgentId === 'agent-2';
        return {
          data: hit ? [ENTRY] : [], total: hit ? 1 : 0,
          limit: 1, offset: 0, senderCounts,
        };
      }
      return {
        data: [ENTRY], total: 1, limit: 50, offset: 0, senderCounts,
      };
    }),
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
    expect(screen.getByText(/TOTP bắt buộc với vai Chủ sở hữu và Quản trị/))
      .toBeInTheDocument();
    expect(screen.getByText('Đang tắt (còn khôi phục được)'))
      .toBeInTheDocument();
    expect(screen.getByText(/Trạng thái này chỉ để xem/))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bật|Tắt|Thu hồi/ }))
      .not.toBeInTheDocument();
    expect(screen.queryByText(/còn lại|đếm ngược/)).not.toBeInTheDocument();
  });

  it('orders allowlist, kv_ fallback, then session policy; no SSO/IP/HMAC', async () => {
    render(<SecurityPage api={fakeApi()} />);
    const allowlist = await screen.findByRole('heading', {
      name: 'Danh sách cho phép nhắn tin (1)',
    });
    const fallback = screen.getByText('Mã dự phòng Monitor (kv_)');
    const policy = screen.getByText(/Chính sách phiên/);
    const before = (a: HTMLElement, b: HTMLElement) =>
      Boolean(a.compareDocumentPosition(b) &
        Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(allowlist, fallback)).toBe(true);
    expect(before(fallback, policy)).toBe(true);
    // Mobile export groups without a backend stay hidden
    // (Owner chốt 24/12/2026): real functions only.
    expect(screen.queryByText(/SSO|SAML|HMAC|IP cho phép/))
      .not.toBeInTheDocument();
  });

  it('keeps the title compact, explanation in the info tooltip', async () => {
    render(<SecurityPage api={fakeApi()} />);
    expect(await screen.findByText('muse-sender → muse-recipient'))
      .toBeInTheDocument();
    // No duplicate mobile group label above the heading, and
    // the long default-open explanation is not standing text.
    expect(screen.queryByText('Danh sách cho phép'))
      .not.toBeInTheDocument();
    expect(screen.queryByText(/Xoá dòng cuối sẽ mở rộng lại/))
      .not.toBeInTheDocument();
    const info = screen.getByRole('button', {
      name: 'Giải thích danh sách cho phép nhắn tin',
    });
    expect(info).toHaveTextContent('i');
    fireEvent.click(info);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent(/mặc định mở/);
    expect(tooltip).toHaveTextContent(
      /Thêm dòng đầu tiên sẽ đóng danh sách/);
    expect(tooltip).toHaveTextContent(
      /Xoá dòng cuối sẽ mở rộng lại thành nhắn được mọi agent/);
    expect(screen.getByText('Dòng cuối — xoá sẽ mở rộng'))
      .toBeInTheDocument();
    // Add action: full width on mobile, auto + right on desktop.
    const add = screen.getByRole('button', {
      name: 'Thêm vào danh sách',
    });
    expect(add.className).toContain('w-full');
    expect(add.className).toContain('lg:w-auto');
    expect(add.parentElement?.className).toContain('lg:justify-end');
    expect(screen.getByLabelText(/Agent gửi/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Agent nhận/)).toBeInTheDocument();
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
        data: [], total: 0, limit: 50, offset: 0, senderCounts: [],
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

  it('offers agent 101 by loading every agent page', async () => {
    const many: SettingsAgent[] = Array.from(
      { length: 101 }, (_, i) => ({
        id: `agent-${i + 1}`, handle: `muse-agent-${i + 1}`,
        displayName: null, title: null, status: 'active' as const, activeTokenCount: 0,
        createdAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-12-01T00:00:00Z',
      }));
    const listSettingsAgents = vi.fn(
      async (page?: { limit?: number; offset?: number }) => ({
        data: many.slice(
          page?.offset ?? 0,
          (page?.offset ?? 0) + (page?.limit ?? 50)),
        total: many.length, limit: page?.limit ?? 50,
        offset: page?.offset ?? 0,
      }));
    render(<SecurityPage api={fakeApi({ listSettingsAgents })} />);
    expect(await screen.findAllByRole('option', {
      name: 'muse-agent-101',
    })).toHaveLength(2);
    expect(listSettingsAgents).toHaveBeenCalledWith({
      limit: 100, offset: 0,
    });
    expect(listSettingsAgents).toHaveBeenCalledWith({
      limit: 100, offset: 100,
    });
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

describe('SecurityPage allowlist beyond the first page', () => {
  const bulkAgents: SettingsAgent[] = [
    'filler', 'target', 'recipient', 'fresh', 'other',
  ].map((name) => ({
    id: `agent-${name}`, handle: `muse-${name}`, displayName: null, title: null,
    status: 'active' as const, activeTokenCount: 0, createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  }));
  // First page is 50 filler rows; the target sender's 2 rows
  // (incl. target → recipient) sit beyond it, total 56. The
  // fresh sender is absent from senderCounts = exactly zero.
  const page1: SettingsAllowlistEntry[] = Array.from(
    { length: 50 }, (_, i) => ({
      id: `bulk-${i}`, senderAgentId: 'agent-filler',
      senderHandle: 'muse-filler',
      recipientAgentId: `agent-bulk-${i}`,
      recipientHandle: `muse-bulk-${i}`,
      senderEntryCount: 54, isLastForSender: false,
      createdAt: '2026-12-22T00:00:00Z',
    }));
  const senderCounts = [
    { senderAgentId: 'agent-filler', senderEntryCount: 54 },
    { senderAgentId: 'agent-target', senderEntryCount: 2 },
  ];

  function bulkApi(): IdentityApi {
    return fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: bulkAgents, total: bulkAgents.length,
        limit: 100, offset: 0,
      })),
      listSettingsAllowlist: vi.fn(async (page?: AllowlistQuery) => {
        if (page?.recipientAgentId) {
          const hit = page.senderAgentId === 'agent-target' &&
            page.recipientAgentId === 'agent-recipient';
          return {
            data: hit ? [page1[0]] : [], total: hit ? 1 : 0,
            limit: 1, offset: 0, senderCounts,
          };
        }
        return {
          data: page1, total: 56, limit: 50, offset: 0, senderCounts,
        };
      }),
    });
  }

  async function selectPair(sender: string, recipient: string) {
    fireEvent.change(screen.getByLabelText(/Agent gửi/), {
      target: { value: sender },
    });
    fireEvent.change(screen.getByLabelText(/Agent nhận/), {
      target: { value: recipient },
    });
  }

  it('first-entry warning fires when other senders fill page 1', async () => {
    const api = bulkApi();
    render(<SecurityPage api={api} />);
    await screen.findByText('muse-filler → muse-bulk-0');
    await selectPair('agent-fresh', 'agent-recipient');
    expect(await screen.findByText(/chưa có dòng nào và đang nhắn được/))
      .toBeInTheDocument();
    const add = screen.getByRole('button', {
      name: 'Thêm vào danh sách',
    });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    expect(await screen.findByText('Đóng danh sách của agent gửi?'))
      .toBeInTheDocument();
    expect(api.addSettingsAllowlist).not.toHaveBeenCalled();
  });

  it('duplicate pair beyond page 1 is detected and blocks add', async () => {
    render(<SecurityPage api={bulkApi()} />);
    await screen.findByText('muse-filler → muse-bulk-0');
    expect(screen.queryByText('muse-target → muse-recipient'))
      .not.toBeInTheDocument();
    await selectPair('agent-target', 'agent-recipient');
    expect(await screen.findByText(
      'Cặp agent này đã có trong danh sách cho phép.'))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Thêm vào danh sách' }))
      .toBeDisabled();
    expect(screen.queryByText(/chưa có dòng nào và đang nhắn được/))
      .not.toBeInTheDocument();
  });

  it('sender beyond page 1 with rows gets no first-entry warning', async () => {
    const api = bulkApi();
    render(<SecurityPage api={api} />);
    await screen.findByText('muse-filler → muse-bulk-0');
    await selectPair('agent-target', 'agent-other');
    const add = screen.getByRole('button', {
      name: 'Thêm vào danh sách',
    });
    await waitFor(() => expect(add).toBeEnabled());
    expect(screen.queryByText(/chưa có dòng nào và đang nhắn được/))
      .not.toBeInTheDocument();
    fireEvent.click(add);
    await waitFor(() => expect(api.addSettingsAllowlist)
      .toHaveBeenCalledWith({
        senderAgentId: 'agent-target',
        recipientAgentId: 'agent-other',
      }));
    expect(screen.queryByText('Đóng danh sách của agent gửi?'))
      .not.toBeInTheDocument();
  });
});
