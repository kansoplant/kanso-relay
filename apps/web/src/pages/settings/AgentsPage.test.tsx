/**
 * Settings > Agent và mã (Owner mock 2026-12-26): compact
 * header with "+ Cấp mã" agent picker, short description, one
 * card per agent (avatar/name/status badge, role-led
 * subline role · @handle + code count, pause-play + detail
 * icon actions), client search over
 * the loaded list, create/suspend/reactivate, token detail
 * modal with one-time issue display, rotate/revoke confirms,
 * error/empty states, step-up retry. No masked-code copy or
 * direct token actions on the card.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  IdentityApi, SettingsAgent, SettingsAgentToken,
} from '@/lib/identity-api';
import { AgentsPage } from './AgentsPage';
import { AgentsTable } from './AgentsTable';

const AGENT: SettingsAgent = {
  id: 'agent-1', handle: 'muse-peter', displayName: 'Peter',
  title: 'Content Marketing Specialist',
  status: 'active', activeTokenCount: 2,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const AGENT2: SettingsAgent = {
  id: 'agent-2', handle: 'muse-ha', displayName: 'Hà Nguyễn',
  title: null,
  status: 'suspended', activeTokenCount: 1,
  createdAt: '2026-12-01T00:00:00Z',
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
  it('lists agent cards with badge, handle and code count; loaded-list search', async () => {
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [AGENT, AGENT2], total: 2, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    expect((await screen.findAllByText('Peter')).length).toBeGreaterThan(0);
    // Card: name + pill badge; role leads the subline, then
    // @handle · code count (shared AgentNameTitle, table size).
    expect(screen.getByText(
      'Content Marketing Specialist · @muse-peter · 2 mã hiệu lực',
    )).toBeInTheDocument();
    expect(screen.getByText('@muse-ha · 1 mã tạm khóa'))
      .toBeInTheDocument();
    expect(screen.getByText('Hoạt động')).toBeInTheDocument();
    expect(screen.getByText('Tạm ngưng')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader')).not.toBeInTheDocument();
    // Icon actions only: pause for active, play for suspended, ⓘ detail.
    expect(screen.getByRole('button', { name: 'Tạm ngưng agent muse-peter' }))
      .toHaveAttribute('title', 'Tạm ngưng');
    expect(screen.getByRole('button', { name: 'Kích hoạt lại agent muse-ha' }))
      .toHaveAttribute('title', 'Kích hoạt lại');
    expect(screen.getByRole('button', { name: 'Chi tiết agent muse-peter' }))
      .toHaveAttribute('title', 'Chi tiết & mã');
    const search = screen.getByPlaceholderText('Tìm trong danh sách đã tải');
    // Diacritic/case-insensitive on name + handle, client only.
    fireEvent.change(search, { target: { value: 'HA NGUYEN' } });
    expect(screen.getAllByText('Hà Nguyễn').length).toBeGreaterThan(0);
    expect(screen.queryByText('Peter')).not.toBeInTheDocument();
    expect(api.listSettingsAgents).toHaveBeenCalledTimes(1);
    fireEvent.change(search, { target: { value: 'MUSE-PETER' } });
    expect(screen.getAllByText('Peter').length).toBeGreaterThan(0);
    // Clearing restores the loaded list without a new API call.
    fireEvent.click(screen.getByRole('button', { name: 'Xoá tìm kiếm' }));
    expect(screen.getAllByText('Hà Nguyễn').length).toBeGreaterThan(0);
    expect(api.listSettingsAgents).toHaveBeenCalledTimes(1);
    // No masked-code copy / direct token actions on cards.
    expect(screen.queryByRole('button', { name: /Sao chép mã/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Xoay mã/ })).not.toBeInTheDocument();
  });

  it('card: long role leads two-line subline; 0 codes; no role', () => {
    const role = 'Trưởng phòng vận hành hệ thống agent rất dài';
    render(<AgentsTable emptyTitle="Chưa có agent" busyId={null}
      selectedId={null} onDetail={vi.fn()} onSuspend={vi.fn()}
      onReactivate={vi.fn()}
      agents={[
        { ...AGENT, title: role, activeTokenCount: 0 },
        { ...AGENT2, title: null, activeTokenCount: 0 },
      ]} />);
    const sub = screen.getByText(`${role} · @muse-peter · Chưa có mã`);
    expect(sub.className).toContain('line-clamp-2');
    expect(sub.className).not.toContain('md:truncate');
    expect(sub).toHaveAttribute(
      'title', `${role} · @muse-peter · Chưa có mã`);
    // No role: meta alone fills the subline, still two-line.
    const bare = screen.getByText('@muse-ha · Chưa có mã');
    expect(bare.className).toContain('line-clamp-2');
    expect(screen.getByText('Hoạt động')).toBeInTheDocument();
    expect(screen.getByText('Tạm ngưng')).toBeInTheDocument();
  });

  it('search scope names loaded vs total when paginated', async () => {
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [AGENT], total: 3, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    expect(screen.getByText(/Đang tìm trong 1 agent đã tải, tổng số 3/))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tải thêm agent \(1\/3\)/ }))
      .toBeInTheDocument();
  });

  it('creates an agent through the dialog without sending scope', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent' }));
    expect(screen.getByRole('dialog', { name: 'Tạo agent mới' }).className)
      .toContain('max-w-[512px]');
    fireEvent.change(screen.getByLabelText(/Tên định danh/), {
      target: { value: 'muse-new' },
    });
    fireEvent.change(screen.getByLabelText(/Tên hiển thị/), {
      target: { value: 'New Agent' },
    });
    fireEvent.change(screen.getByLabelText(/Chức danh/), {
      target: { value: 'Content Marketing Specialist' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tạo agent mới' }));
    // Name and job title travel as separate fields end to end.
    await waitFor(() => expect(api.createSettingsAgent)
      .toHaveBeenCalledWith({
        handle: 'muse-new',
        displayName: 'New Agent',
        title: 'Content Marketing Specialist',
      }));
    expect(await screen.findByText(/Đã tạo agent muse-new/))
      .toBeInTheDocument();
  });

  it('shows the short name; title stays on the card subline', async () => {
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [{ ...AGENT }],
        total: 1, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    expect((await screen.findAllByText('Peter')).length)
      .toBeGreaterThan(0);
    expect(screen.getByText(
      'Content Marketing Specialist · @muse-peter · 2 mã hiệu lực',
    )).toBeInTheDocument();
    // Name is the main line (15/20), larger than the title subline.
    expect(screen.getAllByText('Peter')[0].className)
      .toContain('text-[length:var(--text-title-sm)]');
    expect(screen.queryByText(
      'Peter — Content Marketing Specialist')).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Chi tiết agent muse-peter',
    })[0]);
    const detail = await screen.findByRole('dialog',
      { name: 'Chi tiết mã truy cập — Peter' });
    expect(detail.textContent)
      .toContain('Content Marketing Specialist · muse-peter');
  });

  it('rejects an invalid handle client-side, keeping input', async () => {
    const api = fakeApi();
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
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
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Tạm ngưng agent muse-peter',
    })[0]);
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
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Chi tiết agent muse-peter',
    })[0]);
    expect(await screen.findByText('kr_ab12…')).toBeInTheDocument();
    const detail = screen.getByRole('dialog',
      { name: 'Chi tiết mã truy cập — Peter' });
    expect(detail.className).toContain('max-w-[672px]');
    expect(detail.className).toContain('rounded-t-[var(--radius-lg)]');
    expect(detail.className).toContain('sm:rounded-[var(--radius-md)]');
    expect(screen.getByText('Hiệu lực')).toBeInTheDocument();
    expect(screen.getByText(/Dùng gần nhất/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã mới' }));
    expect(await screen.findByText('kr_issuedplaintext'))
      .toBeInTheDocument();
    expect(screen.getByText(/chỉ hiển thị một lần/)).toBeInTheDocument();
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
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Chi tiết agent muse-peter',
    })[0]);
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

  it('issue and revoke refresh the parent card code count', async () => {
    const counts = [2, 3, 2];
    const listSettingsAgents = vi.fn(async () => ({
      data: [{ ...AGENT, activeTokenCount: counts.shift() ?? 2 }],
      total: 1, limit: 50, offset: 0,
    }));
    const api = fakeApi({ listSettingsAgents });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    expect(screen.getByText(
      'Content Marketing Specialist · @muse-peter · 2 mã hiệu lực',
    )).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Chi tiết agent muse-peter',
    })[0]);
    await screen.findByText('kr_ab12…');
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã mới' }));
    expect(await screen.findByText('kr_issuedplaintext'))
      .toBeInTheDocument();
    // Parent list refetched: card count moves 2 -> 3 behind dialog.
    await waitFor(() => expect(screen.getByText(
      'Content Marketing Specialist · @muse-peter · 3 mã hiệu lực',
    )).toBeInTheDocument());
    expect(listSettingsAgents).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Đã lưu — ẩn mã' }));
    fireEvent.click(screen.getByRole('button', {
      name: 'Thu hồi mã kr_ab12',
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi mã' }));
    await waitFor(() => expect(api.revokeSettingsAgentToken)
      .toHaveBeenCalledWith('token-1'));
    // Revoke refetches too: count returns to 2 without a reload.
    await waitFor(() => expect(screen.getByText(
      'Content Marketing Specialist · @muse-peter · 2 mã hiệu lực',
    )).toBeInTheDocument());
    expect(listSettingsAgents).toHaveBeenCalledTimes(3);
  });

  it('refresh past 100 loaded agents keeps the whole window', async () => {
    // Simulated server: 120 agents, `limit` clamped to 100 like
    // the real API, so one oversized refresh request would
    // shrink the loaded window back to the first 100.
    let tailCount = 2;
    const listSettingsAgents = vi.fn(
      async ({ limit, offset }: { limit: number; offset: number }) => {
        const all = Array.from({ length: 120 }, (_, i) => ({
          ...AGENT, id: `agent-${i}`, handle: `agent-${i}`,
          displayName: `Agent ${i}`, title: null,
          activeTokenCount: i === 119 ? tailCount : 2,
        }));
        const effective = Math.min(limit, 100);
        return {
          data: all.slice(offset, offset + effective),
          total: all.length, limit: effective, offset,
        };
      });
    const api = fakeApi({
      listSettingsAgents,
      listSettingsAgentTokens: vi.fn(async () => ({
        data: [{ ...TOKEN, agentId: 'agent-0' }],
        total: 1, limit: 50, offset: 0,
      })),
      issueSettingsAgentToken: vi.fn(async () => ({
        token: 'kr_issuedplaintext', tokenId: 'token-2',
        agentId: 'agent-0',
        tokenPrefix: 'kr_issu', scope: 'messaging' as const,
        expiresAt: null,
      })),
    });
    render(<AgentsPage api={api} />);
    fireEvent.click(await screen.findByRole('button', {
      name: 'Tải thêm agent (50/120)',
    }));
    fireEvent.click(await screen.findByRole('button', {
      name: 'Tải thêm agent (100/120)',
    }));
    expect(await screen.findByText('@agent-119 · 2 mã hiệu lực'))
      .toBeInTheDocument();
    // Issue a code for the first agent; the parent refresh must
    // reload all 120 (page by page), not clamp to 100.
    fireEvent.click(screen.getByRole('button', {
      name: 'Chi tiết agent agent-0',
    }));
    await screen.findByText('kr_ab12…');
    tailCount = 3;
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã mới' }));
    expect(await screen.findByText(
      'kr_issuedplaintext', {}, { timeout: 10000 },
    )).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(
      '@agent-119 · 3 mã hiệu lực',
    )).toBeInTheDocument(), { timeout: 10000 });
    const calls = listSettingsAgents.mock.calls.map(([arg]) => arg);
    expect(calls.every((c) => c.limit <= 100)).toBe(true);
    expect(calls.some((c) => c.offset === 100)).toBe(true);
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
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', {
      name: 'Chi tiết agent muse-peter',
    })[0]);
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

  it('header "+ Cấp mã" picks an agent, then opens its token detail', async () => {
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [AGENT, AGENT2], total: 2, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    expect(screen.getByText(/Quản lý danh sách agent A2A/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã' }));
    const picker = screen.getByRole('dialog', { name: 'Cấp mã truy cập' });
    fireEvent.click(within(picker).getByRole('button', {
      name: 'Cấp mã cho agent muse-peter',
    }));
    expect(await screen.findByRole('dialog', {
      name: 'Chi tiết mã truy cập — Peter',
    })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cấp mã mới' }))
      .toBeInTheDocument();
  });

  it('play icon reactivates a suspended agent', async () => {
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [AGENT2], total: 1, limit: 50, offset: 0,
      })),
    });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Hà Nguyễn');
    fireEvent.click(screen.getByRole('button', {
      name: 'Kích hoạt lại agent muse-ha',
    }));
    await waitFor(() => expect(api.reactivateSettingsAgent)
      .toHaveBeenCalledWith('agent-2'));
  });

  it('empty and error states with retry', async () => {
    const empty = fakeApi({
      listSettingsAgents: vi.fn(async () => ({
        data: [], total: 0, limit: 50, offset: 0,
      })),
    });
    const { unmount } = render(<AgentsPage api={empty} />);
    expect((await screen.findAllByText(/Chưa có agent nào/)).length)
      .toBeGreaterThan(0);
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
    expect((await screen.findAllByText('Peter')).length).toBeGreaterThan(0);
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
    expect((await screen.findAllByText('Peter')).length).toBeGreaterThan(0);
    expect(api.stepUp).toHaveBeenCalledWith('123456', 'totp');
  });

  it('late token list for agent A never renders under agent B', async () => {
    let resolveA!: (v: unknown) => void;
    const tokenB = { ...TOKEN, id: 'token-b', agentId: 'agent-2', tokenPrefix: 'kr_bb22' };
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({ data: [AGENT, AGENT2], total: 2, limit: 50, offset: 0 })),
      listSettingsAgentTokens: vi.fn((id: string) => id === 'agent-1'
        ? new Promise((res) => { resolveA = res as never; })
        : Promise.resolve({ data: [tokenB], total: 1, limit: 50, offset: 0 })) as never,
    });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', { name: 'Chi tiết agent muse-peter' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Chi tiết agent muse-ha' })[0]);
    expect(await screen.findByText('kr_bb22…')).toBeInTheDocument();
    resolveA({ data: [TOKEN], total: 1, limit: 50, offset: 0 });
    await waitFor(() => expect(screen.getByText('kr_bb22…')).toBeInTheDocument());
    expect(screen.queryByText('kr_ab12…')).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Chi tiết mã truy cập — Hà Nguyễn' })).toBeInTheDocument();
  });

  it('late issue for agent A never shows or copies under agent B', async () => {
    let resolveIssue!: (v: unknown) => void;
    const api = fakeApi({
      listSettingsAgents: vi.fn(async () => ({ data: [AGENT, AGENT2], total: 2, limit: 50, offset: 0 })),
      listSettingsAgentTokens: vi.fn(async (id: string) => ({
        data: id === 'agent-1' ? [TOKEN] : [], total: id === 'agent-1' ? 1 : 0, limit: 50, offset: 0,
      })) as never,
      issueSettingsAgentToken: vi.fn(() => new Promise((res) => { resolveIssue = res as never; })) as never,
    });
    render(<AgentsPage api={api} />);
    await screen.findAllByText('Peter');
    fireEvent.click(screen.getAllByRole('button', { name: 'Chi tiết agent muse-peter' })[0]);
    await screen.findByText('kr_ab12…');
    fireEvent.click(screen.getByRole('button', { name: 'Cấp mã mới' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Chi tiết agent muse-ha' })[0]);
    expect(await screen.findByText(/chưa có mã nào/)).toBeInTheDocument();
    resolveIssue({ token: 'kr_secretA', tokenId: 'token-a2', agentId: 'agent-1', tokenPrefix: 'kr_secr', scope: 'messaging', expiresAt: null });
    await waitFor(() => expect(screen.queryByText('kr_secretA')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Sao chép mã' })).not.toBeInTheDocument();
  });
});
