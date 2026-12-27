/**
 * M9 Slice 4 human sign-in: capability-gated surfaces, generic
 * errors, TOTP enroll + backup codes once, step-up backup code,
 * landing by server routing, profile session revoke.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HumanAuthProvider } from '@/lib/human-auth';
import type {
  HumanRoutingCapabilityDto, IdentityCapabilitiesDto,
} from '@/lib/human-session-api';
import { HumanSessionApi } from '@/lib/human-session-api';
import { HumanLoginPage } from './HumanLoginPage';
import { HumanWorkspace } from './HumanWorkspace';
import { ProfileSecurity } from './ProfileSecurity';
import { StepUpGatePage } from './StepUpGatePage';
import { TotpEnrollPage } from './TotpEnrollPage';

const CAPS: IdentityCapabilitiesDto = {
  identityEnabled: true, mailEnabled: true,
  googleAvailable: true, viewerFallbackEnabled: true,
};

function routing(
  overrides: Partial<HumanRoutingCapabilityDto> = {},
): HumanRoutingCapabilityDto {
  return {
    userId: 'u1', email: 'owner@example.test', displayName: 'Owner',
    organizationId: 'org-1', role: 'owner', gate: 'ok',
    landing: 'messages', canMessages: true, canSendMessage: true, canMonitor: true,
    monitorScope: 'agent-agent-default', ...overrides,
  };
}

function fakeApi(overrides: Record<string, unknown> = {}) {
  return Object.assign(new HumanSessionApi(), {
    capabilities: vi.fn(async () => CAPS),
    routing: vi.fn(async () => null),
    signInEmail: vi.fn(async () => ({ twoFactorRequired: false })),
    verifySignInCode: vi.fn(async () => undefined),
    googleSignInUrl: vi.fn(async () => 'https://accounts.google.test/'),
    enableTotp: vi.fn(async () => ({
      totpURI: 'otpauth://totp/KANSO?secret=JBSWY3DPEHPK3PXP&issuer=KANSO',
      backupCodes: ['aaaa-1111', 'bbbb-2222'],
    })),
    stepUp: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => [
      {
        sessionId: 's1', createdAt: '2026-12-20T00:00:00Z',
        expiresAt: '2027-01-19T00:00:00Z',
        updatedAt: '2026-12-20T01:00:00Z',
        ipAddress: null, userAgent: 'Macintosh', current: true,
      },
      {
        sessionId: 's2', createdAt: '2026-12-19T00:00:00Z',
        expiresAt: '2027-01-18T00:00:00Z',
        updatedAt: '2026-12-19T01:00:00Z',
        ipAddress: null, userAgent: 'iPhone', current: false,
      },
    ]),
    revokeSession: vi.fn(async () => undefined),
    revokeOtherSessions: vi.fn(async () => 1),
    listHumanThreads: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
    getHumanConversation: vi.fn(async () => {
      throw new Error('no thread');
    }),
    listHumanActivity: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
    ...overrides,
  }) as HumanSessionApi;
}

function wrap(api: HumanSessionApi, node: React.ReactNode) {
  return render(
    <HumanAuthProvider api={api}>{node}</HumanAuthProvider>);
}

describe('HumanLoginPage', () => {
  it('shows Google + forgot only per capability; hides both when off', async () => {
    const api = fakeApi();
    const { rerender } = wrap(api,
      <HumanLoginPage capabilities={CAPS} tokenFallback={<p>token-form</p>} />);
    expect(screen.getByRole('button', { name: /Đăng nhập bằng Google/ }))
      .toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Quên mật khẩu?' }))
      .toBeInTheDocument();
    rerender(
      <HumanAuthProvider api={api}>
        <HumanLoginPage
          capabilities={{
            ...CAPS, mailEnabled: false, googleAvailable: false,
            viewerFallbackEnabled: false,
          }}
          tokenFallback={<p>token-form</p>}
        />
      </HumanAuthProvider>);
    expect(screen.queryByRole('button', { name: /Google/ }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Quên mật khẩu?' }))
      .not.toBeInTheDocument();
    expect(screen.getByText(/Liên hệ Chủ sở hữu/)).toBeInTheDocument();
    expect(screen.queryByText('token-form')).not.toBeInTheDocument();
  });

  it('password eye is inside the field; generic error on failure', async () => {
    const api = fakeApi({
      signInEmail: vi.fn(async () => { throw new Error('nope'); }),
    });
    wrap(api, <HumanLoginPage capabilities={CAPS} />);
    fireEvent.change(screen.getByLabelText('Email'),
      { target: { value: 'a@example.test' } });
    const password = screen.getByLabelText('Mật khẩu');
    fireEvent.change(password, { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hiện mật khẩu' }));
    expect(password).toHaveAttribute('type', 'text');
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Email hoặc mật khẩu không đúng.');
  });
});

describe('email sign-in with TOTP enabled', () => {
  it('shows code form, wrong code errors, backup code completes', async () => {
    const verify = vi.fn(async (_code: string, method: string) => {
      if (method === 'totp') throw new Error('rejected');
    });
    const api = fakeApi({
      signInEmail: vi.fn(async () => ({ twoFactorRequired: true })),
      verifySignInCode: verify,
    });
    wrap(api, <HumanLoginPage capabilities={CAPS} />);
    fireEvent.change(screen.getByLabelText('Email'),
      { target: { value: 'owner@example.test' } });
    fireEvent.change(screen.getByLabelText('Mật khẩu'),
      { target: { value: 'OwnerPass123!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    const code = await screen.findByLabelText('Mã xác thực hai lớp');
    fireEvent.change(code, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Mã xác thực không đúng hoặc đã hết hạn.');
    fireEvent.click(screen.getByRole('button', { name: 'Dùng mã dự phòng' }));
    fireEvent.change(screen.getByLabelText('Mã dự phòng'),
      { target: { value: 'aaaa-1111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(verify)
      .toHaveBeenLastCalledWith('aaaa-1111', 'backup-code'));
    await waitFor(() => expect(api.routing).toHaveBeenCalled());
  });
});

describe('TOTP enroll + step-up', () => {
  it('enroll shows secret, confirms code, backup codes once + saved gate', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing({
        gate: 'totp_enrollment_required',
      })),
    });
    wrap(api, <TotpEnrollPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu thiết lập' }));
    expect(await screen.findByLabelText('Khóa thiết lập TOTP'))
      .toHaveTextContent('JBSW Y3DP');
    fireEvent.change(screen.getByLabelText('Mã xác thực hai lớp'),
      { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận mã' }));
    expect(await screen.findByLabelText('Mã dự phòng'))
      .toHaveTextContent('aaaa-1111');
    expect(api.stepUp).toHaveBeenCalledWith('123456', 'totp');
    const enter = screen.getByRole('button', { name: 'Vào KANSO Relay' });
    expect(enter).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Đã lưu mã dự phòng'));
    expect(enter).not.toBeDisabled();
  });

  it('step-up gate accepts a backup code', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing({ gate: 'step_up_required' })),
    });
    wrap(api, <StepUpGatePage />);
    fireEvent.click(screen.getByRole('button', { name: 'Dùng mã dự phòng' }));
    fireEvent.change(screen.getByLabelText('Mã dự phòng'),
      { target: { value: 'aaaa-1111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(api.stepUp)
      .toHaveBeenCalledWith('aaaa-1111', 'backup-code'));
  });
});

describe('HumanWorkspace landing', () => {
  it('monitor role lands on Monitor with honest empty state, no Settings', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing({
        role: 'monitor', landing: 'monitor',
        canMessages: false, canSendMessage: false,
        monitorScope: 'granted',
      })),
    });
    wrap(api, <HumanWorkspace />);
    expect(await screen.findByRole('heading', { name: 'Monitor' }))
      .toBeInTheDocument();
    expect(await screen.findByText(/Chưa có hội thoại nào được chia sẻ/))
      .toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cài đặt' }))
      .not.toBeInTheDocument();
    expect(api.listHumanThreads).toHaveBeenCalledWith('monitor',
      { kind: undefined, limit: 50, offset: 0 });
  });

  it('participant lands on Messenger with honest read-only empty state', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing({
        role: 'participant', canMonitor: false, monitorScope: 'none',
      })),
    });
    wrap(api, <HumanWorkspace />);
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    expect(await screen.findByText(/Chưa có hội thoại nào bạn tham gia/))
      .toBeInTheDocument();
    expect(screen.getByText(/Khi bạn được thêm vào một hội thoại/))
      .toBeInTheDocument();
  });
});

describe('HumanWorkspace new conversation entry (Owner-only v0.1)', () => {
  it('owner sees the button; admin/participant/monitor do not', async () => {
    const owner = wrap(fakeApi({
      routing: vi.fn(async () => routing()),
    }), <HumanWorkspace />);
    expect(await screen.findByRole(
      'button', { name: 'Cuộc trò chuyện mới' }))
      .toBeInTheDocument();
    owner.unmount();

    for (const role of ['admin', 'participant'] as const) {
      const view = wrap(fakeApi({
        routing: vi.fn(async () => routing({ role })),
      }), <HumanWorkspace />);
      expect(await screen.findByRole(
        'heading', { name: 'Messenger' })).toBeInTheDocument();
      expect(await screen.findByText(
        /Chưa có hội thoại nào bạn tham gia/)).toBeInTheDocument();
      expect(screen.queryByRole(
        'button', { name: 'Cuộc trò chuyện mới' }))
        .not.toBeInTheDocument();
      view.unmount();
    }

    wrap(fakeApi({
      routing: vi.fn(async () => routing({
        role: 'monitor', landing: 'monitor',
        canMessages: false, canSendMessage: false,
        monitorScope: 'granted',
      })),
    }), <HumanWorkspace />);
    expect(await screen.findByRole(
      'heading', { name: 'Monitor' })).toBeInTheDocument();
    expect(screen.queryByRole(
      'button', { name: 'Cuộc trò chuyện mới' }))
      .not.toBeInTheDocument();
  });
});

describe('HumanWorkspace soft lock', () => {
  it('workspace wrapper is really inert (React 18) while locked', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing({
        gate: 'session_locked_inactivity',
      })),
    });
    const { container } = wrap(api, <HumanWorkspace />);
    expect(await screen.findByRole('dialog',
      { name: 'Phiên đã khóa mềm' })).toBeInTheDocument();
    const wrapper = container.querySelector('[aria-hidden="true"]');
    expect(wrapper).not.toBeNull();
    // React 18 drops the inert prop; the attribute must be set
    // imperatively so keyboard/pointer cannot reach the content.
    expect(wrapper).toHaveAttribute('inert');
    expect((wrapper as HTMLElement & { inert?: boolean }).inert)
      .toBe(true);
  });
});

describe('ProfileSecurity', () => {
  it('lists devices and revokes another session', async () => {
    const api = fakeApi({
      routing: vi.fn(async () => routing()),
    });
    wrap(api, <ProfileSecurity runWithStepUp={(fn) => fn()} />);
    expect(await screen.findByText('Hiện tại')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(api.revokeSession)
      .toHaveBeenCalledWith('s2'));
    expect(await screen.findByRole('status'))
      .toHaveTextContent(/Đã thu hồi phiên/);
  });
});
