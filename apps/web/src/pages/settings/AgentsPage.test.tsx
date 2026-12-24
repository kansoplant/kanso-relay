/**
 * Settings > Agent và mã (S2): list/create/suspend/reactivate,
 * token detail with one-time issue display, rotate/revoke
 * confirms, error/empty states, step-up retry. No search or
 * token-count UI in v1.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityApi, SettingsAgent, SettingsAgentToken,
} from '@/lib/identity-api';
import { AgentsPage } from './AgentsPage';

const AGENT: SettingsAgent = {
  id: 'agent-1', handle: 'muse-peter', displayName: 'Peter',
  status: 'active', createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const TOKEN: SettingsAgentToken = {
  id: 'token-1', agentId: 'agent-1', tokenPrefix: 'kr_ab12',
  scope: 'messaging', status: 'active', revokedAt: null,
  rotatedAt: null, expiresAt: null,
  lastUsedAt: '2026-12-21T00:00:00Z', createdAt: '2026-12-01T00:00:00Z',
};

function fakeApi(overrides: Partial<IdentityApi> = {}): IdentityApi {
  return {
    listSettingsAgents: vi.fn(async () => ({
      data: [AGENT], total: 1, limit: 50, offset: 0,
    })),
    createSettingsAgent: vi.fn(async (body: { handle: string }) => ({
      ...AGENT, id: 'agent-2', handle: body.handle, displayName: null,
    })),
    suspendSettingsAgent: vi.fn(async () => ({
      ...AGENT, status: 'suspended' as const,
    })),
    reactivateSettingsAgent: vi.fn(async () => AGENT),
    listSettingsAgentTokens: vi.fn(async () => ({
      data: [TOKEN], total: 1, limit: 50, offset: 0,
    })),
    issueSettingsAgentToken: vi.fn(async () => ({
      token: 'kr_issuedplaintext', tokenId: 'token-2',
      agentId: 'agent-1', tokenPrefix: 'kr_issu',
      scope: 'messaging' as const, expiresAt: null,
    })),
    rotateSettingsAgentToken: vi.fn(async () => ({
      token: 'kr_rotatedplaintext', tokenId: 'token-3',
      agentId: 'agent-1', tokenPrefix: 'kr_rota',
      scope: 'messaging' as const, expiresAt: null,
      rotatedTokenId: 'token-1',
    })),
    revokeSettingsAgentToken: vi.fn(async () => ({
      ...TOKEN, status: 'revoked' as const,
      revokedAt: '2026-12-22T00:00:00Z',
    })),
    stepUp: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as IdentityApi;
}

describe('AgentsPage', () => {
  it('lists agents with handle/status; no search or token count', async () => {
    render(<AgentsPage api={fakeApi()} />);
    expect(await screen.findByText('Peter')).toBeInTheDocument();
    expect(screen.getByText('muse-peter')).toBeInTheDocument();
    expect(screen.getByText('Đang hoạt động')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Tìm/)).not.toBeInTheDocument();
    expect(screen.queryByText(/mã đang hiệu lực/)).not.toBeInTheDocument();
  });

  it('creates an agent through the dialog without sending scope', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent' }));
    fireEvent.change(screen.getByLabelText(/Tên định danh/), {
      target: { value: 'muse-new' },
    });
    fireEvent.change(screen.getByLabelText(/Tên hiển thị/), {
      target: { value: 'New Agent' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent mới' }));
    await waitFor(() => expect(api.createSettingsAgent)
      .toHaveBeenCalledWith({ handle: 'muse-new', displayName: 'New Agent' }));
    expect(await screen.findByText(/Đã tạo agent muse-new/))
      .toBeInTheDocument();
  });

  it('rejects an invalid handle client-side, keeping input', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent' }));
    const input = screen.getByLabelText(/Tên định danh/);
    fireEvent.change(input, { target: { value: 'Bad Handle!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent mới' }));
    expect(await screen.findByText(/Tên định danh chỉ gồm/)).toBeInTheDocument();
    expect(input).toHaveValue('Bad Handle!');
    expect(api.createSettingsAgent).not.toHaveBeenCalled();
  });

  it('suspend asks with consequence, then calls the API', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', {
      name: 'Tạm ngưng agent muse-peter',
    }));
    expect(screen.getByText(/bị từ chối xác thực ngay/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tạm ngưng agent' }));
    await waitFor(() => expect(api.suspendSettingsAgent)
      .toHaveBeenCalledWith('agent-1'));
  });

  it('detail lists prefix-only tokens; issue shows plaintext once', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', {
      name: 'Chi tiết agent muse-peter',
    }));
    expect(await screen.findByText('kr_ab12…')).toBeInTheDocument();
    expect(screen.getByText('Đang hiệu lực')).toBeInTheDocument();
    expect(screen.getByText(/Dùng gần nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã mới' }));
    expect(await screen.findByText('kr_issuedplaintext'))
      .toBeInTheDocument();
    expect(screen.getByText(/chỉ hiện đúng một lần/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sao chép mã' }));
    await waitFor(() => expect(writeText)
      .toHaveBeenCalledWith('kr_issuedplaintext'));
    fireEvent.click(screen.getByRole('button', { name: 'Đã lưu — ẩn mã' }));
    await waitFor(() => expect(screen.queryByText('kr_issuedplaintext'))
      .not.toBeInTheDocument());
  });

  it('rotate and revoke require consequence confirms', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', {
      name: 'Chi tiết agent muse-peter',
    }));
    await screen.findByText('kr_ab12…');
    fireEvent.click(screen.getByRole('button', { name: 'Xoay mã kr_ab12' }));
    expect(screen.getByText(/sẽ bị thu hồi ngay/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Xoay mã' }));
    expect(await screen.findByText('kr_rotatedplaintext'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Đã lưu — ẩn mã' }));
    fireEvent.click(screen.getByRole('button', {
      name: 'Thu hồi mã kr_ab12',
    }));
    expect(screen.getByText(/không khôi phục được/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi mã' }));
    await waitFor(() => expect(api.revokeSettingsAgentToken)
      .toHaveBeenCalledWith('token-1'));
  });

  it('admin token: no rotate offered, legacy note, revoke remains', async () => {
    const adminToken: SettingsAgentToken = {
      ...TOKEN, id: 'token-admin', tokenPrefix: 'kr_adm1',
      scope: 'admin',
    };
    const api = fakeApi({
      listSettingsAgentTokens: vi.fn(async () => ({
        data: [TOKEN, adminToken], total: 2, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    await screen.findByText('Peter');
    fireEvent.click(screen.getByRole('button', {
      name: 'Chi tiết agent muse-peter',
    }));
    expect(await screen.findByText('kr_adm1…')).toBeInTheDocument();
    expect(screen.getByText('admin')).toBeInTheDocument();
    expect(screen.getByText(/không xoay được trong Cài đặt/))
      .toBeInTheDocument();
    expect(screen.getByText(/đường quản trị cũ \(\/admin\)/))
      .toBeInTheDocument();
    // Rotate is not offered for the admin token at all, while the
    // messaging token keeps its rotate action.
    expect(screen.queryByRole('button', { name: 'Xoay mã kr_adm1' }))
      .not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Xoay mã kr_ab12' }))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {
      name: 'Thu hồi mã kr_adm1',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi mã' }));
    await waitFor(() => expect(api.revokeSettingsAgentToken)
      .toHaveBeenCalledWith('token-admin'));
    expect(api.rotateSettingsAgentToken).not.toHaveBeenCalled();
  });

  it('empty and error states with retry', async () => {
    const empty = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    const { unmount } = render(<AgentsPage api={empty} />);
    expect(await screen.findByText('Chưa có agent nào'))
      .toBeInTheDocument();
    unmount();
    let calls = 0;
    const flaky = fakeApi({
      listSettingsAgents: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('network down');
        return { data: [AGENT], total: 1, limit: 50, offset: 0 };
      }),
    });
    render(<AgentsPage api={flaky} />);
    expect(await screen.findByText('Không tải được danh sách agent'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Peter')).toBeInTheDocument();
  });

  it('step-up demand opens the dialog and retries once', async () => {
    let calls = 0;
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error('step up'), {
            details: { identityCode: 'step_up_required' },
          });
        }
        return { data: [AGENT], total: 1, limit: 50, offset: 0 };
      }),
    });
    render(<AgentsPage api={api} />);
    expect(await screen.findByText('Xác nhận lại danh tính'))
      .toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Mã xác thực hai lớp'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Peter')).toBeInTheDocument();
    expect(api.stepUp).toHaveBeenCalledWith('123456', 'totp');
  });
});
