/**
 * Profile summary + section nav (visual S4 export): desktop
 * left column card radius 12 p20, avatar 64 centred, name
 * 17/22, email 13/18, role + real 2FA badges; nav card
 * radius 12 p8 with 12/16 items. Mobile: summary card p16,
 * avatar 56 in a row; the nav card is desktop-only (mobile
 * uses the numbered group labels). No avatar upload, no
 * department, no presence dot — none has a backend yet.
 */
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { ROLE_LABELS, type SettingsProfile } from '@/lib/identity-api';
import { profileBodyTextCls } from './profile-classes';

export type ProfileSectionId = 'profile-info' | 'profile-security';

const NAV_ITEMS: Array<{ id: ProfileSectionId; label: string }> = [
  { id: 'profile-info', label: 'Thông tin hồ sơ' },
  { id: 'profile-security', label: 'Bảo mật đăng nhập' },
];

const NAV_ICONS: Record<ProfileSectionId, React.ReactNode> = {
  'profile-info': (
    <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  ),
  'profile-security': (
    <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  ),
};

export function ProfileSummary({ profile, activeSection, onSelect }: {
  profile: SettingsProfile;
  activeSection: ProfileSectionId;
  onSelect: (id: ProfileSectionId) => void;
}) {
  const name = profile.displayName ?? profile.email;
  return (
    <aside aria-label="Điều hướng hồ sơ" className="flex flex-col gap-4">
      <div
        data-profile-summary
        className="flex items-center gap-3 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 lg:flex-col lg:gap-3 lg:p-5 lg:text-center"
      >
        <Avatar
          name={name}
          size="lg"
          className="size-14 text-[length:var(--text-title-md)] lg:size-16 lg:text-[length:var(--text-title-lg)]"
        />
        <div className="min-w-0 flex-1 lg:w-full">
          <h2 className="truncate text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]">
            {name}
          </h2>
          <p className={cn('truncate', profileBodyTextCls)}>
            {profile.email}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 lg:justify-center">
            <Badge variant="primary">{ROLE_LABELS[profile.role]}</Badge>
            <Badge variant={profile.totpVerified ? 'success' : 'warning'}>
              {profile.totpVerified ? '2FA đang bật' : '2FA chưa bật'}
            </Badge>
          </div>
        </div>
      </div>
      <nav
        aria-label="Mục hồ sơ cá nhân"
        className="hidden flex-col gap-1 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 lg:flex"
      >
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-current={activeSection === item.id ? 'true' : undefined}
            onClick={() => onSelect(item.id)}
            className={cn(
              'coarse-touch-target flex min-h-8 items-center gap-3 rounded-[var(--radius-sm)] px-3 py-2 text-left',
              'text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium',
              'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
              activeSection === item.id
                ? 'bg-[var(--bg-selected)] text-[var(--primary-900)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            {NAV_ICONS[item.id]}
            {item.label}
          </button>
        ))}
      </nav>
    </aside>
  );
}
