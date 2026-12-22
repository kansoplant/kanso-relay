/**
 * Settings navigation adapter (M9 Settings S1): the canonical URL
 * contract for the organisation Settings frame. SettingsNav stays
 * presentational; this module owns which sections exist, who may
 * see them, and how a pathname resolves — including the default,
 * unknown (404) and forbidden redirects. Pure functions only: the
 * hook in use-settings-navigation.ts wires them to History.
 *
 * A section renders only when the role is permitted AND the slice
 * that implements it has landed (`available`) AND its capability
 * is on (Thương hiệu). Menus without permission are hidden
 * entirely, never shown disabled; unbuilt sections are hidden the
 * same way so the frame never carries a dead button. Later slices
 * flip `available` when their screen ships.
 */
import type { HumanRole } from '@kanso-relay/shared';

export type SettingsSectionId =
  | 'members' | 'agents' | 'brand' | 'security' | 'audit';

export interface SettingsCapabilities {
  /** Thương hiệu ships in its own remediation round; off = hidden. */
  brand?: boolean;
}

export interface SettingsSectionDef {
  id: SettingsSectionId;
  label: string;
  /** Roles allowed by the M9 matrix (plan §5); server still enforces. */
  roles: readonly HumanRole[];
  /** True once the implementing slice has landed (S1: members). */
  available: boolean;
  capability?: keyof SettingsCapabilities;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  { id: 'members', label: 'Thành viên', roles: ['owner', 'admin'], available: true },
  // S2: agent/token administration is Owner-only.
  { id: 'agents', label: 'Agent và mã', roles: ['owner'], available: false },
  // Brand round chốt its own matrix; fail closed to Owner until then.
  { id: 'brand', label: 'Thương hiệu', roles: ['owner'], available: false, capability: 'brand' },
  // S3a/S3b: allowlist + kv_ fallback status are Owner-only.
  { id: 'security', label: 'Bảo mật hệ thống', roles: ['owner'], available: false },
  // S3a: Admin may read the audit log.
  { id: 'audit', label: 'Nhật ký kiểm toán', roles: ['owner', 'admin'], available: false },
];

export const SETTINGS_BASE_PATH = '/settings';

export function settingsPath(section: SettingsSectionId): string {
  return `${SETTINGS_BASE_PATH}/${section}`;
}

export function isSettingsPath(pathname: string): boolean {
  return pathname === SETTINGS_BASE_PATH
    || pathname.startsWith(`${SETTINGS_BASE_PATH}/`);
}

/** Participant/Monitor never enter organisation Settings. */
export function canEnterSettings(role: HumanRole | null): boolean {
  return role === 'owner' || role === 'admin';
}

export function visibleSettingsSections(
  role: HumanRole | null,
  capabilities: SettingsCapabilities = {},
): SettingsSectionDef[] {
  if (!role) return [];
  return SETTINGS_SECTIONS.filter((section) =>
    section.available
    && section.roles.includes(role)
    && (!section.capability || capabilities[section.capability] === true));
}

export type SettingsResolution =
  | { kind: 'section'; section: SettingsSectionId }
  /** Mobile menu list at bare /settings (desktop redirects instead). */
  | { kind: 'menu' }
  | {
      kind: 'redirect';
      to: string;
      reason: 'default' | 'not-found' | 'forbidden' | 'canonical';
    };

/**
 * Resolve a /settings* pathname for a role. `mobile` only changes
 * bare /settings: the menu list on mobile, a redirect to the
 * default section on desktop (where the menu column is always
 * visible beside the content).
 */
export function resolveSettingsPath(
  pathname: string,
  role: HumanRole | null,
  capabilities: SettingsCapabilities = {},
  mobile = false,
): SettingsResolution {
  const visible = visibleSettingsSections(role, capabilities);
  const fallback = visible[0]
    ? settingsPath(visible[0].id)
    : '/';
  if (!canEnterSettings(role) || visible.length === 0) {
    return { kind: 'redirect', to: '/', reason: 'forbidden' };
  }
  if (pathname === SETTINGS_BASE_PATH) {
    return mobile
      ? { kind: 'menu' }
      : { kind: 'redirect', to: fallback, reason: 'default' };
  }
  const rest = pathname.slice(SETTINGS_BASE_PATH.length + 1);
  const [segment, ...extra] = rest.split('/');
  const def = SETTINGS_SECTIONS.find((s) => s.id === segment);
  if (!def || extra.some((part) => part !== '')) {
    return { kind: 'redirect', to: fallback, reason: 'not-found' };
  }
  if (!def.roles.includes(role as HumanRole)) {
    return { kind: 'redirect', to: fallback, reason: 'forbidden' };
  }
  if (!visible.some((s) => s.id === def.id)) {
    // Known and permitted, but the slice/capability is not live yet:
    // treat as not found rather than rendering a dead screen.
    return { kind: 'redirect', to: fallback, reason: 'not-found' };
  }
  if (pathname !== settingsPath(def.id)) {
    return { kind: 'redirect', to: settingsPath(def.id), reason: 'canonical' };
  }
  return { kind: 'section', section: def.id };
}
