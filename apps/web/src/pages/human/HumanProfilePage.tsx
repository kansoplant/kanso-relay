/**
 * Hồ sơ cá nhân (Settings S4): display name (editable), email
 * and role (read-only), password change, TOTP device/backup
 * codes and device sessions — in the common frame, shared
 * components, only controls with a real backend. Personal
 * preferences (theme/language/notifications) have no
 * cookie-session backend yet, so they are hidden, not faked.
 * Opened from the avatar; every human role manages only their
 * own account (server enforces from the session principal).
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Avatar } from '@/components/shared';
import { PageError, PageLoading } from '@/components/page-state';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useHumanAuth } from '@/lib/human-auth';
import {
  ROLE_LABELS, type IdentityApi, type SettingsProfile,
} from '@/lib/identity-api';
import { StepUpDialog } from '../settings/StepUpDialog';
import { PageHeader } from '@/components/layout/page-header';
import { useStepUpCoordinator } from '../settings/use-step-up-coordinator';
import { ProfilePasswordForm } from './ProfilePasswordForm';
import { ProfileSecurity } from './ProfileSecurity';
import { ProfileTotpSection } from './ProfileTotpSection';

const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

export function HumanProfilePage({ api }: { api: IdentityApi }) {
  const { api: humanApi, refresh, signOut } = useHumanAuth();
  const [profile, setProfile] = useState<SettingsProfile | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [nameNotice, setNameNotice] = useState<string | null>(null);
  const coordinator = useStepUpCoordinator({
    stepUp: (code, method) => humanApi.stepUp(code, method ?? 'totp'),
    confirmSensitive: (code, method, action, digest) =>
      humanApi.confirmSensitive(code, method, action, digest),
  });

  const load = useCallback(async () => {
    try {
      const loaded = await api.getSettingsProfile!();
      setProfile(loaded);
      setDisplayName(loaded.displayName ?? '');
      setLoadError(null);
    } catch {
      setLoadError('Không tải được hồ sơ. Kiểm tra kết nối rồi thử lại.');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const onSecurityChanged = useCallback(async () => {
    await load();
    // Gate may now demand step-up (password change) or TOTP
    // re-enrollment (privileged disable): routing decides.
    await refresh();
  }, [load, refresh]);

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (savingName || !displayName.trim()) return;
    setSavingName(true);
    setNameError(null);
    setNameNotice(null);
    try {
      const updated = await api.updateSettingsDisplayName!(
        displayName.trim());
      setProfile(updated);
      setDisplayName(updated.displayName ?? '');
      setNameNotice('Đã lưu tên hiển thị.');
      await refresh();
    } catch {
      setNameError('Không lưu được tên hiển thị. Thử lại sau.');
    } finally {
      setSavingName(false);
    }
  }

  if (!profile && !loadError) {
    return (
      <div className="h-full overflow-y-auto p-[var(--space-6)]">
        <PageLoading label="Đang tải hồ sơ…" />
      </div>
    );
  }
  if (!profile) {
    return (
      <div className="h-full overflow-y-auto p-[var(--space-6)]">
        <PageError
          title="Không tải được hồ sơ"
          message={loadError ?? 'Đã có lỗi xảy ra.'}
          onRetry={() => void load()}
        />
      </div>
    );
  }

  const name = profile.displayName ?? profile.email;
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Hồ sơ cá nhân"
        description="Quản lý thông tin tài khoản và bảo mật đăng nhập của bạn."
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
      <section className="mx-auto max-w-xl p-[var(--space-4)] sm:p-[var(--space-6)]">
        <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)]">
          <Avatar name={name} size="lg" />
          <h1 className="mt-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            {name}
          </h1>
          <p className={bodyCls}>
            {profile.email} · {ROLE_LABELS[profile.role]}
          </p>

          <form
            onSubmit={(e) => void saveName(e)}
            className="mt-[var(--space-5)] flex flex-col gap-[var(--space-3)]"
          >
            <FormField label="Tên hiển thị" required>
              {(field) => (
                <Input
                  {...field}
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  autoComplete="name"
                  maxLength={80}
                  aria-label="Tên hiển thị"
                />
              )}
            </FormField>
            <FormField
              label="Email"
              hint="Email đăng nhập không đổi tại đây."
            >
              {(field) => (
                <Input
                  {...field}
                  value={profile.email}
                  readOnly
                  aria-label="Email"
                />
              )}
            </FormField>
            <FormField
              label="Vai trò"
              hint="Vai trò do quản trị tổ chức cấp, chỉ đọc tại đây."
            >
              {(field) => (
                <Input
                  {...field}
                  value={ROLE_LABELS[profile.role]}
                  readOnly
                  aria-label="Vai trò"
                />
              )}
            </FormField>
            {nameError && (
              <p role="alert" className="text-[var(--status-error)]">
                {nameError}
              </p>
            )}
            {nameNotice && (
              <p role="status" className={bodyCls}>{nameNotice}</p>
            )}
            <Button
              type="submit"
              disabled={savingName || !displayName.trim() ||
                displayName.trim() === (profile.displayName ?? '')}
              className="self-start"
            >
              {savingName ? 'Đang lưu…' : 'Lưu tên hiển thị'}
            </Button>
          </form>

          <ProfilePasswordForm
            api={api}
            profile={profile}
            runWithStepUp={coordinator.runWithStepUp}
            onChanged={onSecurityChanged}
          />
          <ProfileTotpSection
            api={api}
            profile={profile}
            runWithStepUp={coordinator.runWithStepUp}
            onChanged={onSecurityChanged}
            enableTotp={(password) => humanApi.enableTotp(password)}
            confirmTotp={(code) => humanApi.stepUp(code, 'totp')}
          />
          <ProfileSecurity runWithStepUp={coordinator.runWithStepUp} />

          <button
            type="button"
            onClick={() => void signOut()}
            className="mt-[var(--space-5)] min-h-11 rounded-[var(--radius-md)] px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Đăng xuất
          </button>
        </div>
      </section>
      </div>
      <StepUpDialog
        open={coordinator.open}
        onClose={coordinator.cancel}
        onSubmit={coordinator.submit}
      />
    </div>
  );
}
