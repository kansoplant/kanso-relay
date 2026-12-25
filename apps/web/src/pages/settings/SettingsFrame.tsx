/**
 * Organisation Settings frame (visual S1): desktop page header +
 * 240px menu column (32px items) + content capped by
 * SETTINGS_CONTENT_CLASS (1600px, left-aligned) so a wide
 * desktop does not leave a large empty band on the right;
 * mobile profile card + grouped card
 * rows with description/chevron, then the content screen with a
 * back button. URL state lives in the navigation adapter
 * (settings-navigation.ts + use-workspace-navigation.ts). Only
 * permitted, already-built sections render — no dead menus, and
 * Thương hiệu stays hidden until its capability turns on.
 */
import type { ReactNode } from 'react';
import type { HumanRole } from '@kanso-relay/shared';
import { SettingsNav } from '@/components/ui/settings-nav';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { PageHeader } from '@/components/layout/page-header';
import type { IdentityApi } from '@/lib/identity-api';
import { AgentsPage } from './AgentsPage';
import { AuditPage } from './AuditPage';
import { SecurityPage } from './SecurityPage';
import { MembersPage } from './MembersPage';
import { SETTINGS_CONTENT_CLASS } from './settings-layout';
import {
  visibleSettingsSections,
  type SettingsCapabilities, type SettingsSectionId,
} from './settings-navigation';

const SECTION_ICONS: Record<SettingsSectionId, ReactNode> = {
  members: (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="8" r="3" /><path d="M3 20c1-4 11-4 12 0M16 5a3 3 0 0 1 0 6M18 14c2 1 3 3 3 6" />
    </svg>
  ),
  agents: (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <rect x="4" y="8" width="16" height="11" rx="2" /><path d="M12 8V4M8 4h8" /><circle cx="9" cy="13" r="1" /><circle cx="15" cy="13" r="1" />
    </svg>
  ),
  brand: (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" /><circle cx="8.5" cy="10" r="1" /><circle cx="12" cy="7.5" r="1" /><circle cx="15.5" cy="10" r="1" />
    </svg>
  ),
  security: (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z" /><path d="m9 12 2 2 4-4" />
    </svg>
  ),
  audit: (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 3h9l4 4v14H6z" /><path d="M9 12h6M9 16h6" />
    </svg>
  ),
};

/** Mobile grouped-card descriptions: real capability text only,
 *  never the export's simulated counts (plan mục 5). */
const SECTION_DESCRIPTIONS: Record<SettingsSectionId, string> = {
  members: 'Thành viên, lời mời và quyền xem hội thoại',
  agents: 'Cấp và thu hồi mã truy cập cho agent',
  brand: 'Nhận diện và giao diện tổ chức',
  security: 'Allowlist agent và mã xem dự phòng',
  audit: 'Lịch sử thao tác quản trị',
};

const chevron = (
  <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0 text-[var(--text-muted)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="m9 6 6 6-6 6" />
  </svg>
);

export interface SettingsFrameProps {
  role: HumanRole;
  api: IdentityApi;
  /** Active section; null shows the mobile menu list. */
  section: SettingsSectionId | null;
  capabilities?: SettingsCapabilities;
  onSelectSection: (section: SettingsSectionId) => void;
  onBackToMenu: () => void;
  /** Mobile profile card (plan mục 5); real session identity. */
  profileName?: string;
  profileEmail?: string;
  profileRoleLabel?: string;
  onOpenProfile?: () => void;
  /** Mobile back from the Settings menu to the workspace. */
  onExitSettings?: () => void;
}

export function SettingsFrame({
  role, api, section, capabilities, onSelectSection, onBackToMenu,
  profileName, profileEmail, profileRoleLabel, onOpenProfile,
  onExitSettings,
}: SettingsFrameProps) {
  const sections = visibleSettingsSections(role, capabilities);
  const items = sections.map((def) => ({
    id: def.id, label: def.label, icon: SECTION_ICONS[def.id],
  }));
  const active = section ?? sections[0]?.id ?? '';
  const select = (id: string) => onSelectSection(id as SettingsSectionId);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="Cài đặt tổ chức"
        description="Quản trị thành viên, agent, bảo mật hệ thống và nhật ký kiểm toán."
      />
      <div className="flex min-h-0 flex-1">
      <aside className="hidden w-60 shrink-0 flex-col gap-1 border-r border-[var(--border-default)] bg-[var(--bg-surface)] p-4 md:flex">
        <SettingsNav
          items={items}
          activeId={active}
          onSelect={select}
          ariaLabel="Cài đặt tổ chức"
        />
      </aside>
      <div className="min-w-0 flex-1 overflow-y-auto [scroll-padding-bottom:calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+16px)] md:[scroll-padding-bottom:0px]">
        {section === null ? (
          <section className="w-full p-4 pb-[calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+24px)] md:hidden">
            <div className="mb-4 flex items-center gap-2">
              {onExitSettings && (
                <button
                  type="button"
                  aria-label="Quay lại"
                  onClick={onExitSettings}
                  className="grid size-11 shrink-0 place-items-center rounded-full border border-[var(--border-default)] bg-[var(--bg-surface-translucent)] text-[var(--text-secondary)] backdrop-blur-[16px] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]"
                >
                  <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m14 6-6 6 6 6" />
                  </svg>
                </button>
              )}
              <h1 className="text-[22px] leading-[28px] font-semibold text-[var(--text-primary)]">
                Cài đặt tổ chức
              </h1>
            </div>
            {profileName && (
              <button
                type="button"
                onClick={onOpenProfile}
                disabled={!onOpenProfile}
                aria-label="Hồ sơ cá nhân"
                className="mb-5 flex w-full items-center gap-3 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 text-left focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)] disabled:cursor-default"
              >
                <Avatar name={profileName} size="md" className="size-11" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-[15px] leading-[20px] font-semibold text-[var(--text-primary)]">
                      {profileName}
                    </span>
                    {profileRoleLabel && (
                      <Badge variant="primary">{profileRoleLabel}</Badge>
                    )}
                  </span>
                  {profileEmail && (
                    <span className="block truncate text-[13px] leading-[18px] text-[var(--text-secondary)]">
                      {profileEmail}
                    </span>
                  )}
                </span>
                {chevron}
              </button>
            )}
            <h2 className="mb-2 text-[12px] leading-[14px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
              Tổ chức &amp; quản trị
            </h2>
            <nav aria-label="Cài đặt tổ chức">
              <ul className="divide-y divide-[var(--border-default)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
                {sections.map((def) => (
                  <li key={def.id}>
                    <button
                      type="button"
                      aria-label={def.label}
                      aria-describedby={`settings-desc-${def.id}`}
                      onClick={() => select(def.id)}
                      className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]"
                    >
                      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
                        {SECTION_ICONS[def.id]}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12px] leading-[16px] font-medium text-[var(--text-primary)]">
                          {def.label}
                        </span>
                        <span
                          id={`settings-desc-${def.id}`}
                          className="block text-[13px] leading-[18px] text-[var(--text-secondary)]"
                        >
                          {SECTION_DESCRIPTIONS[def.id]}
                        </span>
                      </span>
                      {chevron}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          </section>
        ) : (
          <div className="p-4 pb-[calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+24px)] md:p-6">
            <button
              type="button"
              aria-label="Quay lại danh sách Cài đặt"
              onClick={onBackToMenu}
              className="mb-3 flex min-h-11 items-center gap-1 rounded-[var(--radius-md)] px-2 text-[13px] leading-[18px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] md:hidden"
            >
              <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="m14 6-6 6 6 6" />
              </svg>
              Cài đặt
            </button>
            <div className={SETTINGS_CONTENT_CLASS}>
            {section === 'members' && (
              <MembersPage api={api} currentRole={role} />
            )}
            {section === 'agents' && role === 'owner' && (
              <AgentsPage api={api} />
            )}
            {section === 'security' && role === 'owner' && (
              <SecurityPage api={api} />
            )}
            {section === 'audit' &&
              (role === 'owner' || role === 'admin') && (
                <AuditPage api={api} />
              )}
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
