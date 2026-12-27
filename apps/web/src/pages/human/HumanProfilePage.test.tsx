/**
 * Hồ sơ cá nhân (visual S4): display name editable with toast,
 * email/role read-only, security divider rows expanding the
 * real forms, password form only with credential capability,
 * backup codes shown once, TOTP disable consequence, session
 * divider box, and no fake controls (avatar upload, department,
 * preferences, remaining-code count, 12-character claim).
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
      canSendMessage: true,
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

function renderPage(api: IdentityApi, onBack?: () => void) {
  return render(
    <HumanAuthProvider api={fakeHumanApi()}>
      <HumanProfilePage api={api} onBack={onBack} />
    </HumanAuthProvider>,
  );
}

async function expandRow(name: string) {
  const row = await screen.findByRole('button', { name });
  expect(row).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(row);
  expect(row).toHaveAttribute('aria-expanded', 'true');
}

describe('HumanProfilePage', () => {
  it('shows profile, read-only email/role, devices, no fake prefs', async () => {
    renderPage(fakeIdentityApi());
    expect(await screen.findByRole('heading', { name: 'Anh Trần' }))
      .toBeInTheDocument();
    expect(screen.getByLabelText('Email')).toHaveAttribute('readonly');
    expect(screen.getAllByText('Chủ sở hữu').length).toBeGreaterThan(0);
    expect(screen.getByText('Cố định')).toBeInTheDocument();
    expect(screen.getByText('2FA đang bật')).toBeInTheDocument();
    expect(await screen.findByText('Hiện tại')).toBeInTheDocument();
    expect(screen.getByText(/1 phiên đang hoạt động/))
      .toBeInTheDocument();
    expect(screen.queryByLabelText(/Giao diện|Ngôn ngữ|Thông báo/))
      .not.toBeInTheDocument();
  });

  it('saves display name through the wrapper', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    const input = await screen.findByLabelText('Tên hiển thị');
    fireEvent.change(input, { target: { value: 'Trần Lập' } });
    const saveButtons = screen.getAllByRole('button', {
      name: 'Lưu thay đổi',
    });
    fireEvent.click(saveButtons[saveButtons.length - 1]);
    await waitFor(() => {
      expect(api.updateSettingsDisplayName)
        .toHaveBeenCalledWith('Trần Lập');
    });
    const toast = await screen.findByText(
      'Đã lưu thay đổi hồ sơ cá nhân.');
    expect(toast).toHaveAttribute('role', 'status');
    // Toast clears the floating bottom menu on mobile.
    expect(toast.className).toContain('--mobile-menu-height');
    expect(toast.className).toContain('z-[var(--z-toast)]');
  });

  it('changes password and warns other devices are signed out', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    await expandRow('Đổi mật khẩu');
    fireEvent.change(await screen.findByLabelText('Mật khẩu hiện tại'), {
      target: { value: 'OwnerPass123!' },
    });
    fireEvent.change(screen.getByLabelText('Mật khẩu mới'), {
      target: { value: 'OwnerNew123!' },
    });
    fireEvent.change(screen.getByLabelText('Nhập lại mật khẩu mới'), {
      target: { value: 'OwnerNew123!' },
    });
    fireEvent.click(screen.getByRole('button', {
      name: 'Xác nhận đổi mật khẩu',
    }));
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
    expect(screen.queryByRole('button', { name: 'Đổi mật khẩu' }))
      .not.toBeInTheDocument();
    await expandRow('Quản lý 2FA');
    expect(screen.queryByLabelText('Mật khẩu tài khoản'))
      .not.toBeInTheDocument();
  });

  it('regenerates backup codes, shown once behind saved confirm', async () => {
    const api = fakeIdentityApi();
    renderPage(api);
    await expandRow('Quản lý 2FA');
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
    await expandRow('Quản lý 2FA');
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
  it('visual S4: numbered groups, no fake fields, VN sign out', async () => {
    const onBack = vi.fn();
    renderPage(fakeIdentityApi(), onBack);
    expect(await screen.findByText('1. Thông tin hồ sơ'))
      .toBeInTheDocument();
    expect(screen.getByText('2. Bảo mật đăng nhập')).toBeInTheDocument();
    expect(screen.queryByText(/Phòng ban|Tùy chọn cá nhân/))
      .not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Đổi ảnh|Xóa ảnh/ }))
      .not.toBeInTheDocument();
    expect(screen.queryByText(/12 ký tự|Còn \d+\/\d+|ngày trước/))
      .not.toBeInTheDocument();
    expect(screen.getByText(/ít nhất 8 ký tự/)).toBeInTheDocument();
    // Mobile round save: 40px visual, >=44px coarse target
    // (S0 contract); starts disabled (nothing dirty).
    const roundSave = screen.getAllByRole('button', {
      name: 'Lưu thay đổi',
    })[0];
    expect(roundSave.className).toContain('size-10');
    expect(roundSave.className).toContain('coarse-touch-target');
    for (const item of screen.getAllByRole('button', {
      name: /Thông tin hồ sơ|Bảo mật đăng nhập/,
    })) {
      expect(item.className).toContain('coarse-touch-target');
    }
    expect(roundSave).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Đăng xuất' }))
      .toBeInTheDocument();
    expect(screen.queryByText('Log out')).not.toBeInTheDocument();
  });
});
