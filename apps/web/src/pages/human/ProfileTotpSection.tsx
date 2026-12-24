/**
 * Profile > Xác thực hai lớp (visual S4): divider row with a
 * real Đang bật/Chưa bật badge (mobile tappable, chevron 20)
 * expanding status actions — backup-code regeneration (shown
 * exactly once, old codes die immediately; no remaining-count
 * badge, the backend does not expose it), disable with
 * consequence confirm (Owner/Admin then land in re-enrollment
 * — TOTP stays mandatory for privileged roles), and enrollment
 * for accounts without TOTP yet. Credential accounts must
 * present their password; Google-only accounts rely on the
 * fresh step-up proof the server enforces.
 */
import { useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { PasswordInput } from '@/components/ui/input';
import { ProfileTotpEnroll } from './ProfileTotpEnroll';
import { ProfileBackupCodes } from './ProfileBackupCodes';
import type { IdentityApi, SettingsProfile } from '@/lib/identity-api';
import type { TotpEnrollment } from '@/lib/human-session-api';
import { profileErrorCode } from '@/lib/settings-profile-api';
import { ProfileSecurityRow } from './ProfileSecurityRow';

const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

export function ProfileTotpSection({
  api, profile, runWithStepUp, onChanged, enableTotp, confirmTotp,
}: {
  api: IdentityApi;
  profile: SettingsProfile;
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
  onChanged: () => Promise<void>;
  enableTotp: (password?: string) => Promise<TotpEnrollment>;
  confirmTotp: (code: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null);

  const passwordBody = () =>
    profile.hasPassword ? { password } : {};
  const fail = (err: unknown, fallback: string) => {
    const codeValue = profileErrorCode(err);
    setError(codeValue === 'profile_password_rejected' ||
        codeValue === 'profile_password_required'
      ? 'Mật khẩu tài khoản không đúng hoặc còn thiếu.'
      : fallback);
  };

  async function regenerate() {
    setBusy('regen');
    setError(null);
    setNotice(null);
    try {
      const out = await runWithStepUp(() =>
        api.regenerateSettingsBackupCodes!(passwordBody()));
      setBackupCodes(out.backupCodes);
      setPassword('');
    } catch (err) {
      fail(err, 'Không cấp lại được mã dự phòng. Thử lại sau.');
    } finally {
      setBusy(null);
    }
  }

  async function disable() {
    setBusy('disable');
    setError(null);
    try {
      await runWithStepUp(() =>
        api.disableSettingsTotp!(passwordBody()));
      setConfirmDisable(false);
      setPassword('');
      setBackupCodes(null);
      setNotice(profile.totpRequired
        ? 'Đã tắt thiết bị hai lớp cũ. Vai trò của bạn bắt buộc ' +
          'có hai lớp nên hệ thống sẽ đưa bạn sang thiết lập thiết bị mới.'
        : 'Đã tắt xác thực hai lớp và đăng xuất các thiết bị khác.');
      await onChanged();
    } catch (err) {
      setConfirmDisable(false);
      fail(err, 'Không tắt được xác thực hai lớp. Thử lại sau.');
    } finally {
      setBusy(null);
    }
  }

  async function startEnroll(event: FormEvent) {
    event.preventDefault();
    setBusy('enroll');
    setError(null);
    try {
      setEnrollment(await enableTotp(
        profile.hasPassword ? password : undefined));
      setPassword('');
    } catch {
      setError('Không bắt đầu được thiết lập. Kiểm tra mật khẩu rồi thử lại.');
    } finally {
      setBusy(null);
    }
  }

  async function confirmEnroll(code: string) {
    setBusy('confirm');
    setError(null);
    try {
      await confirmTotp(code);
      setBackupCodes(enrollment?.backupCodes ?? null);
      setEnrollment(null);
      setNotice('Đã bật xác thực hai lớp cho thiết bị mới.');
      await onChanged();
    } catch {
      setError('Mã xác thực không đúng hoặc đã hết hạn.');
    } finally {
      setBusy(null);
    }
  }

  const description = (profile.totpVerified
    ? 'Ứng dụng xác thực (TOTP) đang bảo vệ tài khoản khi đăng ' +
      'nhập và thao tác nhạy cảm. Mã dự phòng dùng một lần để ' +
      'khôi phục khi mất thiết bị xác thực.'
    : 'Chưa bật. Bật hai lớp để bảo vệ tài khoản khi mật khẩu bị lộ.')
    + (profile.totpRequired
      ? ' Vai trò Chủ sở hữu/Quản trị bắt buộc dùng hai lớp.'
      : '');

  return (
    <ProfileSecurityRow
      title="Xác thực hai lớp (2FA)"
      badge={(
        <Badge variant={profile.totpVerified ? 'success' : 'warning'}>
          {profile.totpVerified ? 'Đang bật' : 'Chưa bật'}
        </Badge>
      )}
      description={description}
      actionLabel="Quản lý 2FA"
      expanded={open}
      onToggle={() => setOpen((v) => !v)}
    >
      {error && <p role="alert" className="text-[var(--status-error)]">{error}</p>}
      {notice && <p role="status" className={bodyCls}>{notice}</p>}

      {profile.hasPassword && !enrollment && (
        <div className="mt-3 max-w-md">
          <FormField
            label="Mật khẩu tài khoản"
            hint="Cần để cấp lại mã dự phòng, tắt hoặc thiết lập hai lớp."
          >
            {(field) => (
              <PasswordInput
                {...field}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                aria-label="Mật khẩu tài khoản"
              />
            )}
          </FormField>
        </div>
      )}

      {profile.totpVerified && (
        <div className="mt-[var(--space-3)] flex flex-wrap gap-[var(--space-2)]">
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null ||
              (profile.hasPassword && !password)}
            onClick={() => void regenerate()}
          >
            {busy === 'regen' ? 'Đang cấp lại…' : 'Cấp lại mã dự phòng'}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy !== null ||
              (profile.hasPassword && !password)}
            onClick={() => setConfirmDisable(true)}
          >
            {profile.totpRequired
              ? 'Đổi thiết bị hai lớp'
              : 'Tắt xác thực hai lớp'}
          </Button>
        </div>
      )}

      {!profile.totpVerified && !enrollment && (
        <form onSubmit={(e) => void startEnroll(e)} className="mt-[var(--space-3)]">
          <Button
            type="submit"
            disabled={busy !== null ||
              (profile.hasPassword && !password)}
          >
            {busy === 'enroll' ? 'Đang tạo mã…' : 'Thiết lập hai lớp'}
          </Button>
        </form>
      )}

      {enrollment && (
        <ProfileTotpEnroll enrollment={enrollment}
          busy={busy === 'confirm'} onConfirm={confirmEnroll} />
      )}
      {backupCodes && (
        <ProfileBackupCodes backupCodes={backupCodes}
          onDone={() => setBackupCodes(null)} />
      )}

      <ConfirmDialog
        open={confirmDisable}
        title={profile.totpRequired
          ? 'Đổi thiết bị hai lớp?'
          : 'Tắt xác thực hai lớp?'}
        description={
          'Thiết bị xác thực hiện tại và mọi mã dự phòng sẽ ngừng ' +
          'hoạt động, các thiết bị đăng nhập khác bị đăng xuất. ' +
          (profile.totpRequired
            ? 'Vai trò của bạn bắt buộc có hai lớp: bạn sẽ phải ' +
              'thiết lập thiết bị mới ngay sau bước này mới vào ' +
              'được hệ thống.'
            : 'Tài khoản sẽ chỉ còn được bảo vệ bằng mật khẩu ' +
              'hoặc Google cho tới khi bạn bật lại.')
        }
        confirmLabel={profile.totpRequired
          ? 'Tắt thiết bị cũ'
          : 'Tắt hai lớp'}
        onConfirm={disable}
        onCancel={() => setConfirmDisable(false)}
      />
    </ProfileSecurityRow>
  );
}
