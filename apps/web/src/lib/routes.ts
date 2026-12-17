/** M8.5 shell routes: six primary destinations (spec UI-CHOT-M8). */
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
  { route: 'messages', label: 'Messages', description: 'Hội thoại con người tham gia.' },
  { route: 'monitor', label: 'Monitor', description: 'Giám sát hội thoại agent–agent, chỉ xem.' },
  { route: 'directory', label: 'Directory', description: 'Danh bạ con người, agent và phòng ban.' },
  { route: 'notifications', label: 'Notifications', description: 'Thông báo sự kiện Relay trong ứng dụng.' },
  { route: 'settings', label: 'Settings', description: 'Cài đặt và quản trị theo quyền.' },
  { route: 'profile', label: 'Profile', description: 'Hồ sơ và tùy chọn cá nhân.' },
];
