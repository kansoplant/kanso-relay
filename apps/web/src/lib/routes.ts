/** M8.5 shell routes: six primary destinations (spec UI-CHOT-M8). */
import {
  conversationPath, parseConversationPath,
} from './conversation-url';

export type Route =
  | 'messages'
  | 'monitor'
  | 'directory'
  | 'notifications'
  | 'settings'
  | 'profile';

export interface NavItem {
  route: Route;
  label: string;
  description: string;
}

export const NAV_ITEMS: NavItem[] = [
  { route: 'messages', label: 'Messenger', description: 'Hội thoại con người tham gia.' },
  { route: 'monitor', label: 'Monitor', description: 'Giám sát hội thoại agent–agent, chỉ xem.' },
  { route: 'directory', label: 'Directory', description: 'Danh bạ con người, agent và phòng ban.' },
  { route: 'notifications', label: 'Notifications', description: 'Thông báo sự kiện Relay trong ứng dụng.' },
  { route: 'settings', label: 'Settings', description: 'Cài đặt và quản trị theo quyền.' },
  { route: 'profile', label: 'Profile', description: 'Hồ sơ và tùy chọn cá nhân.' },
];

/**
 * Canonical shell paths (visual remediation V0): conversation
 * modes carry the threadId; other destinations are flat. Entry
 * paths differ only in which routes their capability allows —
 * a route outside the allowed set never renders (no dead tab).
 */
export function routePath(route: Route, threadId?: string | null): string {
  if (route === 'messages' || route === 'monitor') {
    return conversationPath(route, threadId);
  }
  return `/${route}`;
}

export function parseRoutePath(
  pathname: string, allowed: readonly Route[],
): { route: Route; threadId: string | null } | null {
  const conversation = parseConversationPath(pathname);
  if (conversation) {
    return allowed.includes(conversation.mode)
      ? { route: conversation.mode, threadId: conversation.threadId }
      : null;
  }
  const segment = pathname.split('/').filter(Boolean);
  if (segment.length === 1) {
    const route = segment[0] as Route;
    if (route !== 'messages' && route !== 'monitor'
      && allowed.includes(route)) {
      return { route, threadId: null };
    }
  }
  return null;
}
