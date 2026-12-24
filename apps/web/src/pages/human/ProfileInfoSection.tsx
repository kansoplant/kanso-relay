/**
 * Profile > Thông tin hồ sơ (visual S4 export): section card
 * radius 12, header px20 py16 border-b (title 17/22, save
 * button height 36), body p20 / mobile p16, form two columns
 * gap16 from sm with height-40 radius-8 subtle inputs (44 on
 * mobile via the shared input contract). Role is one column
 * on mobile; department and avatar upload have no backend
 * and stay hidden. The mobile round save button in the page
 * header submits this same form by id.
 */
import type { FormEvent } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { ROLE_LABELS, type SettingsProfile } from '@/lib/identity-api';
import {
  profileBodyTextCls, profileCardCls, profileGroupLabelCls,
  profileSectionHeaderCls, profileSectionTitleCls,
} from './profile-classes';

export const PROFILE_INFO_FORM_ID = 'profile-info-form';

export function ProfileInfoSection({
  profile, displayName, onDisplayName, saving, canSave,
  error, onSave,
}: {
  profile: SettingsProfile;
  displayName: string;
  onDisplayName: (value: string) => void;
  saving: boolean;
  canSave: boolean;
  error: string | null;
  onSave: (event: FormEvent) => void;
}) {
  return (
    <section
      id="profile-info"
      aria-labelledby="profile-info-title"
      className="flex scroll-mt-4 flex-col gap-2"
    >
      <h2 className={profileGroupLabelCls}>1. Thông tin hồ sơ</h2>
      <div className={profileCardCls}>
        <div className={profileSectionHeaderCls}>
          <div>
            <h2 id="profile-info-title" className={profileSectionTitleCls}>
              Thông tin hồ sơ
            </h2>
            <p className={`mt-0.5 ${profileBodyTextCls}`}>
              Tên hiển thị và thông tin vai trò trong tổ chức.
            </p>
          </div>
          <Button
            type="submit"
            form={PROFILE_INFO_FORM_ID}
            disabled={saving || !canSave}
            className="shrink-0"
          >
            {saving ? 'Đang lưu…' : 'Lưu thay đổi'}
          </Button>
        </div>
        <form
          id={PROFILE_INFO_FORM_ID}
          onSubmit={onSave}
          className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2 md:p-5"
        >
          <FormField label="Tên hiển thị" required>
            {(field) => (
              <Input
                {...field}
                value={displayName}
                onChange={(e) => onDisplayName(e.target.value)}
                autoComplete="name"
                maxLength={80}
                aria-label="Tên hiển thị"
              />
            )}
          </FormField>
          <FormField label="Email đăng nhập">
            {(field) => (
              <Input
                {...field}
                value={profile.email}
                readOnly
                aria-label="Email"
                className="font-[family-name:var(--font-mono)] text-[var(--text-secondary)]"
              />
            )}
          </FormField>
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
              Vai trò tổ chức
            </span>
            <div className="flex min-h-11 items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 md:min-h-10">
              <span className="truncate text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-primary)]">
                {ROLE_LABELS[profile.role]}
              </span>
              <Badge variant="primary" className="shrink-0">Cố định</Badge>
            </div>
          </div>
          {error && (
            <p role="alert" className="text-[var(--status-error)] sm:col-span-2">
              {error}
            </p>
          )}
        </form>
      </div>
    </section>
  );
}
