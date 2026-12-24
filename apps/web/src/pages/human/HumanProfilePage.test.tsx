/**
 * Hồ sơ cá nhân (Settings S4): display name editable, email/role
 * read-only, password form only with credential capability,
 * backup codes shown once, TOTP disable consequence for
 * privileged roles, no fake preference controls.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HumanAuthProvider } from '@/lib/human-auth';
import type { IdentityApi, SettingsProfile } from '@/lib/identity-api';
import { HumanSessionApi } from '@/lib/human-session-api';
import { HumanProfilePage } from './HumanProfilePage';

const PROFILE: SettingsProfile = {
  userId: 'u1', displayName: 'Anh Trần', email: 'owner@example.test',
  emailVerified: true, role: 'owner', organizationId: 'org-1',
  hasPassword: true, providers: ['credential'],
  totpVerified: true, totpRequired: true,
};

function fakeHumanApi() {
  return Object.assign(new HumanSessionApi(), {
    capabilities: vi.fn(async () => ({
      identityEnabled: true, mailEnabled: true,
      googleAvailable: true, viewerFallbackEnabled: true,
    })),
    routing: vi.fn(async () => ({
      userId: 'u1', email: 'owner@example.test',
      displayName: 'Anh Trần', organizationId: 'org-1',
      role: 'owner' as const, gate: 'ok' as const,
      landing: 'messages' as const, canMessages: true,
      canMonitor: true, monitorScope: 'agent-agent-default' as const,
    })),
    stepUp: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
    enableTotp: vi.fn(async () => ({
      totpURI: 'otpauth://totp/KANSO?secret=<redacted>',
      backupCodes: ['aaaa-1111'],
    })),
    listSessions: vi.fn(async () => [{
      sessionId: 's1', createdAt: '2026-12-20T00:00:00Z',
      expiresAt: '2027-01-19T00:00:00Z',
      updatedAt: '2026-12-20T01:00:00Z',
      ipAddress: null, userAgent: 'Macintosh', current: true,
    }]),
    revokeSession: vi.fn(async () => undefined),
    revokeOtherSessions: vi.fn(async () => 0),
  });
}

function fakeIdentityApi(
  profile: SettingsProfile = PROFILE,
  overrides: Partial<IdentityApi> = {},
): IdentityApi {
  return {
    getSettingsProfile: vi.fn(async () => profile),
    updateSettingsDisplayName: vi.fn(async (displayName: string) => ({
      ...profile, displayName,
    })),
    changeSettingsPassword: vi.fn(async () => ({ changed: true as const })),
    disableSettingsTotp: vi.fn(async () => ({
      totpVerified: false as const, totpRequired: profile.totpRequired,
    })),
    regenerateSettingsBackupCodes: vi.fn(async () => ({
      backupCodes: ['ccccc-ddddd', 'eeeee-fffff'],
    })),
    ...overrides,
  } as unknown as IdentityApi;
}

function renderPage(api: IdentityApi) {
  return render(
    <HumanAuthProvider api={fakeHumanApi()}>
      <HumanProfilePage api={api} />
    </HumanAuthProvider>,
  );
}

describe('HumanProfilePage', () => {
  it('shows profile, read-only email/role, devices, no fake prefs', async () => {
    renderPage(fakeIdentityApi());
    expect(await screen.findByRole('heading', { name: 'Anh Trần' }))
      .toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Vai trò')).toHaveValue('Chủ sở hữu');
    expect(screen.getByLabelText('Vai trò')).toHaveAttribute('readonly');
    expect(await screen.findByText(/Thiết bị này/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Giao diện|Ngôn ngữ|Thông báo/))
      .not.toBeInTheDocument();
  });

  it('saves display name through the wrapper', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    const input = await screen.findByLabelText('Tên hiển thị');
    fireEvent.change(input, { target: { value: 'Trần Lập' } });
    fireEvent.click(screen.getByRole('button', {
      name: 'Lưu tên hiển thị',
    }));
    await waitFor(() => {
      expect(api.updateSettingsDisplayName)
        .toHaveBeenCalledWith('Trần Lập');
    });
    expect(await screen.findByText('Đã lưu tên hiển thị.'))
      .toBeInTheDocument();
  });

  it('changes password and warns other devices are signed out', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    fireEvent.change(await screen.findByLabelText('Mật khẩu hiện tại'), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), {
      target: { value: 'OwnerNew123!' },
    });
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu mới'), {
      target: { value: 'OwnerNew123!' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Đổi mật khẩu' }));
    await waitFor(() => {
      expect(api.changeSettingsPassword).toHaveBeenCalledWith({
        currentPassword: 'OwnerPass123!',
        newPassword: 'OwnerNew123!',
      });
    });
    expect(await screen.findByText(/Mọi thiết bị khác đã bị đăng xuất/))
      .toBeInTheDocument();
  });

  it('google-only account has no password form', async () => {
    renderPage(fakeIdentityApi({
      ...PROFILE, hasPassword: false, providers: ['google'],
    }));
    expect(await screen.findByText(/đăng nhập bằng Google/))
      .toBeInTheDocument();
    expect(screen.queryByLabelText('Mật khẩu hiện tại'))
      .not.toBeInTheDocument();
    expect(screen.queryByLabelText('Mật khẩu tài khoản'))
      .not.toBeInTheDocument();
  });

  it('regenerates backup codes, shown once behind saved confirm', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    fireEvent.change(await screen.findByLabelText('Mật khẩu tài khoản'), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.click(screen.getByRole('button', {
      name: 'Cấp lại mã dự phòng',
    }));
    expect(await screen.findByText('ccccc-ddddd')).toBeInTheDocument();
    expect(screen.getByText(/chỉ hiện một lần/)).toBeInTheDocument();
    const done = screen.getByRole('button', { name: 'Đã xong' });
    expect(done).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Đã lưu mã dự phòng'));
    expect(done).not.toBeDisabled();
    fireEvent.click(done);
    await waitFor(() => {
      expect(screen.queryByText('ccccc-ddddd')).not.toBeInTheDocument();
    });
  });

  it('privileged TOTP change confirm states re-enrollment', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    fireEvent.change(await screen.findByLabelText('Mật khẩu tài khoản'), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.click(screen.getByRole('button', {
      name: 'Đổi thiết bị hai lớp',
    }));
    expect(await screen.findByText(/thiết lập thiết bị mới ngay/))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', {
      name: 'Tắt thiết bị cũ',
    }));
    await waitFor(() => {
      expect(api.disableSettingsTotp)
        .toHaveBeenCalledWith({ password: 'OwnerPass123!' });
    });
  });

  it('load failure offers retry', async () => {
    const api = fakeIdentityApi(PROFILE, {
      getSettingsProfile: vi.fn(async () => {
        throw new Error('network');
      }),
    });
    renderPage(api);
    expect(await screen.findByText('Không tải được hồ sơ'))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' }))
      .toBeInTheDocument();
  });
});
