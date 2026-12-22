/**
 * Organisation Settings frame (M9 Settings S1): internal menu
 * column on desktop, menu-list screen + content screen with a
 * back button on mobile. The menu is the shared presentational
 * SettingsNav; URL state lives in the navigation adapter
 * (settings-navigation.ts + use-workspace-navigation.ts). Only
 * permitted, already-built sections render — no dead menus, and
 * Thương hiệu stays hidden until its capability turns on.
 */
import type { ReactNode } from 'react';
import type { HumanRole } from '@kanso-relay/shared';
import { SettingsNav } from '@/components/ui/settings-nav';
import type { IdentityApi } from '@/lib/identity-api';
import { AgentsPage } from './AgentsPage';
import { AuditPage } from './AuditPage';
import { SecurityPage } from './SecurityPage';
import { MembersPage } from './MembersPage';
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

export interface SettingsFrameProps {
  role: HumanRole;
  api: IdentityApi;
  /** Active section; null shows the mobile menu list. */
  section: SettingsSectionId | null;
  capabilities?: SettingsCapabilities;
  onSelectSection: (section: SettingsSectionId) => void;
  onBackToMenu: () => void;
}

export function SettingsFrame({
  role, api, section, capabilities, onSelectSection, onBackToMenu,
}: SettingsFrameProps) {
  const sections = visibleSettingsSections(role, capabilities);
  const items = sections.map((def) => ({
    id: def.id, label: def.label, icon: SECTION_ICONS[def.id],
  }));
  const active = section ?? sections[0]?.id ?? '';
  const select = (id: string) => onSelectSection(id as SettingsSectionId);

  return (
    <div className="flex h-full min-h-0">
      <aside className="hidden w-60 shrink-0 flex-col gap-[var(--space-4)] border-r border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] md:flex">
        <h1 className="text-[length:var(--text-title3)] leading-[var(--leading-title3)] font-semibold text-[var(--text-primary)]">
          Cài đặt
        </h1>
        <SettingsNav
          items={items}
          activeId={active}
          onSelect={select}
          ariaLabel="Cài đặt tổ chức"
        />
      </aside>
      <div className="min-w-0 flex-1 overflow-y-auto">
        {section === null ? (
          <section className="mx-auto w-full max-w-xl p-[var(--space-4)] md:hidden">
            <h1 className="mb-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
              Quản trị tổ chức
            </h1>
            <SettingsNav
              items={items}
              activeId=""
              onSelect={select}
              ariaLabel="Cài đặt tổ chức"
            />
          </section>
        ) : (
          <div className="p-[var(--space-4)] sm:p-[var(--space-6)]">
            <button
              type="button"
              aria-label="Quay lại danh sách Cài đặt"
              onClick={onBackToMenu}
              className="mb-[var(--space-3)] flex min-h-11 items-center gap-[var(--space-1)] rounded-[var(--radius-md)] px-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] md:hidden"
            >
              <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="m14 6-6 6 6 6" />
              </svg>
              Cài đặt
            </button>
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
        )}
      </div>
    </div>
  );
}
