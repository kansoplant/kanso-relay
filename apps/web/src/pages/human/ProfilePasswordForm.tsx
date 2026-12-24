/**
 * Profile > Mật khẩu (visual S4): divider row with a height-36
 * action (mobile: tappable row, chevron 20) expanding the real
 * change form. Only credential accounts get the form;
 * Google-only accounts get an explanation and no dead control.
 * No "last changed" date — the backend does not expose one.
 * Minimum length is the backend's 8 characters, not the
 * export's 12. The server revokes other sessions and rotates
 * this one; Owner/Admin re-confirm step-up via refresh.
 */
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { PasswordInput } from '@/components/ui/input';
import type { IdentityApi, SettingsProfile } from '@/lib/identity-api';
import { profileErrorCode } from '@/lib/settings-profile-api';
import { profileBodyTextCls } from './profile-classes';
import { ProfileSecurityRow } from './ProfileSecurityRow';

export function ProfilePasswordForm({
  api, profile, runWithStepUp, onChanged,
}: {
  api: IdentityApi;
  profile: SettingsProfile;
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
  onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!profile.hasPassword) {
    return (
      <ProfileSecurityRow
        title="Mật khẩu"
        description={
          'Tài khoản này đăng nhập bằng Google và chưa có mật khẩu ' +
          'riêng, nên không có mật khẩu để đổi. Bảo vệ tài khoản ' +
          'bằng xác thực hai lớp bên dưới.'
        }
      />
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (next.length < 8) {
      setError('Mật khẩu mới cần ít nhất 8 ký tự.');
      return;
    }
    if (next !== confirm) {
      setError('Mật khẩu mới nhập lại chưa khớp.');
      return;
    }
    if (next === current) {
      setError('Mật khẩu mới phải khác mật khẩu hiện tại.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await runWithStepUp(() => api.changeSettingsPassword!({
        currentPassword: current, newPassword: next,
      }));
      setCurrent('');
      setNext('');
      setConfirm('');
      setNotice(
        'Đã đổi mật khẩu. Mọi thiết bị khác đã bị đăng xuất; ' +
        'thiết bị này có thể cần xác nhận lại mã hai lớp.');
      await onChanged();
    } catch (err) {
      setError(profileErrorCode(err) === 'profile_password_rejected'
        ? 'Mật khẩu hiện tại không đúng.'
        : 'Không đổi được mật khẩu. Thử lại sau.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ProfileSecurityRow
      title="Mật khẩu"
      description="Đổi mật khẩu sẽ đăng xuất mọi thiết bị khác ngay lập tức. Mật khẩu mới cần ít nhất 8 ký tự."
      actionLabel="Đổi mật khẩu"
      expanded={open}
      onToggle={() => setOpen((v) => !v)}
    >
      <form
        onSubmit={(e) => void submit(e)}
        className="grid grid-cols-1 gap-4 sm:grid-cols-2"
      >
        <FormField label="Mật khẩu hiện tại" required>
          {(field) => (
            <PasswordInput
              {...field}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoComplete="current-password"
              aria-label="Mật khẩu hiện tại"
            />
          )}
        </FormField>
        <FormField label="Mật khẩu mới" hint="Ít nhất 8 ký tự." required>
          {(field) => (
            <PasswordInput
              {...field}
              value={next}
              onChange={(e) => setNext(e.target.value)}
              autoComplete="new-password"
              aria-label="Mật khẩu mới"
            />
          )}
        </FormField>
        <FormField label="Nhập lại mật khẩu mới" required>
          {(field) => (
            <PasswordInput
              {...field}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              aria-label="Nhập lại mật khẩu mới"
            />
          )}
        </FormField>
        <div className="flex items-end">
          <Button
            type="submit"
            disabled={busy || !current || !next || !confirm}
          >
            {busy ? 'Đang đổi…' : 'Xác nhận đổi mật khẩu'}
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-[var(--status-error)] sm:col-span-2">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className={`${profileBodyTextCls} sm:col-span-2`}>
            {notice}
          </p>
        )}
      </form>
    </ProfileSecurityRow>
  );
}
