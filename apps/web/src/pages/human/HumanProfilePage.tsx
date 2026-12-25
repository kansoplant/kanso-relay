/**
 * Hồ sơ cá nhân (Settings/Profile visual S4, export
 * docs/visual/screens/profile/{desktop,mobile}/export):
 * desktop max-w1280 grid 260 + 1fr gap24 with summary/nav
 * left and section cards right; mobile summary card, numbered
 * group labels, grouped cards, back + title + round primary
 * save (>=44px coarse touch target) in the common frame, toast above the floating bottom
 * menu. Only controls with a real backend render: avatar
 * upload, department, password-changed date, backup-code
 * remaining count, session location and personal preferences
 * have no cookie-session backend and stay hidden.
 */
import { useState } from 'react';
import { PageError, PageLoading } from '@/components/page-state';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/layout/page-header';
import type { IdentityApi } from '@/lib/identity-api';
import { StepUpDialog } from '../settings/StepUpDialog';
import { useHumanProfile } from './use-human-profile';
import {
  ProfileSummary, type ProfileSectionId,
} from './ProfileSummary';
import {
  ProfileInfoSection, PROFILE_INFO_FORM_ID,
} from './ProfileInfoSection';
import { ProfilePasswordForm } from './ProfilePasswordForm';
import { ProfileTotpSection } from './ProfileTotpSection';
import { ProfileSecurity } from './ProfileSecurity';
import {
  profileBodyTextCls, profileCardCls, profileGroupLabelCls,
  profileSectionHeaderCls, profileSectionTitleCls,
} from './profile-classes';

export function HumanProfilePage({ api, onBack }: {
  api: IdentityApi;
  /** Mobile back target in the common frame. */
  onBack?: () => void;
}) {
  const state = useHumanProfile(api);
  const [activeSection, setActiveSection] =
    useState<ProfileSectionId>('profile-info');
  const { profile } = state;

  if (!profile && !state.loadError) {
    return (
      <div className="h-full overflow-y-auto p-6">
        <PageLoading label="Đang tải hồ sơ…" />
      </div>
    );
  }
  if (!profile) {
    return (
      <div className="h-full overflow-y-auto p-6">
        <PageError
          title="Không tải được hồ sơ"
          message={state.loadError ?? 'Đã có lỗi xảy ra.'}
          onRetry={() => void state.load()}
        />
      </div>
    );
  }

  const selectSection = (id: ProfileSectionId) => {
    setActiveSection(id);
    document.getElementById(id)?.scrollIntoView({
      behavior: 'smooth', block: 'start',
    });
  };
  const canSave = state.nameDirty && !state.savingName;

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title="Hồ sơ cá nhân"
        description="Quản lý thông tin tài khoản và bảo mật đăng nhập của bạn."
      />
      <div className="min-h-0 flex-1 overflow-y-auto [scroll-padding-bottom:calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+16px)] md:[scroll-padding-bottom:0px]">
        <main className="mx-auto grid w-full max-w-[1280px] grid-cols-1 items-start gap-5 p-4 pb-[calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+24px)] md:gap-6 md:p-6 lg:grid-cols-[260px_minmax(0,1fr)]">
          {/* Mobile header in the common frame (export): back +
              title + round primary save for the real form. */}
          <div className="flex items-center justify-between gap-2 md:hidden">
            <div className="flex min-w-0 items-center gap-2">
              {onBack && (
                <button
                  type="button"
                  aria-label="Quay lại"
                  onClick={onBack}
                  className="grid size-11 shrink-0 place-items-center rounded-full border border-[var(--border-default)] bg-[var(--bg-surface-translucent)] text-[var(--text-secondary)] backdrop-blur-[16px] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]"
                >
                  <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m14 6-6 6 6 6" />
                  </svg>
                </button>
              )}
              <h1 className="truncate text-[length:var(--text-title-lg)] leading-[var(--leading-title-lg)] font-semibold text-[var(--text-primary)]">
                Hồ sơ cá nhân
              </h1>
            </div>
            <button
              type="submit"
              form={PROFILE_INFO_FORM_ID}
              aria-label="Lưu thay đổi"
              title="Lưu thay đổi"
              disabled={!canSave}
              className="coarse-touch-target grid size-10 shrink-0 place-items-center rounded-full bg-[var(--action-primary)] text-[var(--text-inverse)] hover:bg-[var(--action-primary-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)] disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)]"
            >
              <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m5 13 4 4L19 7" />
              </svg>
            </button>
          </div>

          <ProfileSummary
            profile={profile}
            activeSection={activeSection}
            onSelect={selectSection}
          />

          <div className="flex min-w-0 flex-col gap-5 md:gap-6">
            <ProfileInfoSection
              profile={profile}
              displayName={state.displayName}
              onDisplayName={state.setDisplayName}
              saving={state.savingName}
              canSave={state.nameDirty}
              error={state.nameError}
              onSave={(e) => void state.saveName(e)}
            />
            <section
              id="profile-security"
              aria-labelledby="profile-security-title"
              className="flex scroll-mt-4 flex-col gap-2"
            >
              <h2 className={profileGroupLabelCls}>
                2. Bảo mật đăng nhập
              </h2>
              <div className={profileCardCls}>
                <div className={profileSectionHeaderCls}>
                  <div>
                    <h2
                      id="profile-security-title"
                      className={profileSectionTitleCls}
                    >
                      Bảo mật đăng nhập
                    </h2>
                    <p className={`mt-0.5 ${profileBodyTextCls}`}>
                      Mật khẩu, xác thực hai lớp (2FA), mã dự phòng
                      và các phiên thiết bị đang hoạt động.
                    </p>
                  </div>
                </div>
                <div className="divide-y divide-[var(--border-default)]">
                  <ProfilePasswordForm
                    api={api}
                    profile={profile}
                    runWithStepUp={state.coordinator.runWithStepUp}
                    onChanged={state.onSecurityChanged}
                  />
                  <ProfileTotpSection
                    api={api}
                    profile={profile}
                    runWithStepUp={state.coordinator.runWithStepUp}
                    onChanged={state.onSecurityChanged}
                    enableTotp={state.enableTotp}
                    confirmTotp={state.confirmTotp}
                  />
                  <ProfileSecurity
                    runWithStepUp={state.coordinator.runWithStepUp}
                  />
                </div>
              </div>
            </section>
            <Button
              type="button"
              variant="destructive-outline"
              className="self-start"
              onClick={() => void state.signOut()}
            >
              Đăng xuất
            </Button>
          </div>
        </main>
      </div>
      {state.toast && (
        <div
          role="status"
          data-profile-toast
          className="fixed inset-x-4 bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)] z-[var(--z-toast)] rounded-[var(--radius-md)] bg-[var(--text-primary)] px-4 py-3 text-center text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--bg-surface)] shadow-[var(--shadow-lg)] md:inset-x-auto md:right-6 md:bottom-6 md:text-left"
        >
          {state.toast}
        </div>
      )}
      <StepUpDialog
        open={state.coordinator.open}
        onClose={state.coordinator.cancel}
        onSubmit={state.coordinator.submit}
      />
    </div>
  );
}
