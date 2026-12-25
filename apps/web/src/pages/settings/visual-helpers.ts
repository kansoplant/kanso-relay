import type { AvatarTone } from '@/components/shared/avatar';
import type {
  Invite, Member, MemberRole, SettingsAgent,
} from '@/lib/identity-api';

/**
 * Shared presentation helpers for Settings Members/Agents
 * (visual S2). Pure functions only — no API, no state.
 */

/**
 * Search normalisation: case- and diacritic-insensitive, so
 * "hanah", "HÀNAH" and "ha nah" style queries match Vietnamese
 * names/handles typed without dấu. đ/Đ do not decompose under
 * NFD, so they are mapped explicitly.
 */
export function normalizeSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

export function matchesSearch(query: string, ...fields: Array<string | null | undefined>): boolean {
  const needle = normalizeSearch(query);
  if (!needle) return true;
  return fields.some((field) => field != null && normalizeSearch(field).includes(needle));
}

const AVATAR_TONES: AvatarTone[] = ['sage', 'blue', 'sand', 'lavender', 'neutral'];

/**
 * Rotating avatar colour from the export (sage/blue/sand/…),
 * keyed by a stable id so filtering/reordering the list does
 * not repaint a person/agent.
 */
export function avatarToneFor(key: string): AvatarTone {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('vi-VN');
}

/** Member status presentation: always a badge with dot (export). */
export function memberStatus(status: string | undefined): {
  label: string;
  variant: 'success' | 'warning';
  locked: boolean;
} {
  if (status === 'locked') {
    return { label: 'Bị khóa', variant: 'warning', locked: true };
  }
  if (!status || status === 'active') {
    return { label: 'Đang hoạt động', variant: 'success', locked: false };
  }
  return { label: status, variant: 'warning', locked: false };
}

/**
 * Client list filtering (ES-22: derived state lives outside the
 * component; pages only render the result). All filters run on
 * data already loaded — no API call, no extra page fetch.
 */
export type MemberStatusFilter = 'all' | 'active' | 'locked';

export function filterMembers(
  members: Member[],
  query: string,
  role: 'all' | MemberRole,
  status: MemberStatusFilter,
): Member[] {
  return members.filter((member) =>
    matchesSearch(query, member.name, member.email) &&
    (role === 'all' || member.role === role) &&
    (status === 'all' ||
      (status === 'locked'
        ? member.status === 'locked'
        : member.status !== 'locked')));
}

export function filterInvites(invites: Invite[], query: string): Invite[] {
  return invites.filter((invite) => matchesSearch(query, invite.email));
}

/** Agent search contract: loaded list only, name + handle. */
export function filterAgents(
  agents: SettingsAgent[], query: string,
): SettingsAgent[] {
  if (!query.trim()) return agents;
  return agents.filter((agent) =>
    matchesSearch(query, agent.displayName, agent.title, agent.handle));
}
