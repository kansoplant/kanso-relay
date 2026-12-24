/**
 * Profile > Xác thực hai lớp (Settings S4): status, backup-code
 * regeneration (shown exactly once, old codes die immediately),
 * disable with consequence confirm (Owner/Admin then land in
 * re-enrollment — TOTP stays mandatory for privileged roles),
 * and enrollment for accounts without TOTP yet (đổi thiết bị =
 * tắt thiết bị cũ rồi thiết lập thiết bị mới). Credential
 * accounts must present their password; Google-only accounts
 * rely on the fresh step-up proof the server enforces.
 */
import { useState, type FormEvent } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { PasswordInput } from '@/components/ui/input';
import { ProfileTotpEnroll } from './ProfileTotpEnroll';
import { ProfileBackupCodes } from './ProfileBackupCodes';
import type { IdentityApi, SettingsProfile } from '@/lib/identity-api';
import type { TotpEnrollment } from '@/lib/human-session-api';
import { profileErrorCode } from '@/lib/settings-profile-api';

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

  return (
    <section aria-label="Xác thực hai lớp" className="mt-[var(--space-6)] border-t border-[var(--border-default)] pt-[var(--space-4)]">
      <h2 className="font-semibold text-[var(--text-primary)]">
        Xác thực hai lớp (TOTP)
      </h2>
      <p className={`mt-[var(--space-1)] ${bodyCls}`}>
        {profile.totpVerified
          ? 'Đang bật. Mã từ ứng dụng xác thực được yêu cầu khi ' +
            'đăng nhập và trước thao tác nhạy cảm.'
          : 'Chưa bật. Bật hai lớp để bảo vệ tài khoản khi mật khẩu bị lộ.'}
        {profile.totpRequired
          ? ' Vai trò Chủ sở hữu/Quản trị bắt buộc dùng hai lớp.'
          : ''}
      </p>
      {error && (
        <p role="alert" className="mt-[var(--space-2)] text-[var(--status-error)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className={`mt-[var(--space-2)] ${bodyCls}`}>
          {notice}
        </p>
      )}

      {profile.hasPassword && !enrollment && (
        <div className="mt-[var(--space-3)]">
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
        <ProfileTotpEnroll
          enrollment={enrollment}
          busy={busy === 'confirm'}
          onConfirm={confirmEnroll}
        />
      )}

      {backupCodes && (
        <ProfileBackupCodes
          backupCodes={backupCodes}
          onDone={() => setBackupCodes(null)}
        />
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
    </section>
  );
}
