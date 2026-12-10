/** Dashboard routes. The shell + Overview + Connections are Worker A
 *  (M4); Messages / Queues / Security are other M4 workers' pages and
 *  render a placeholder until they land. */
export type Route = 'overview' | 'messages' | 'queues' | 'connections' | 'security';

export interface NavItem {
  route: Route;
  label: string;
  /** Short description shown on the placeholder pages. */
  description: string;
}

export const NAV_ITEMS: NavItem[] = [
  { route: 'overview', label: 'Overview', description: 'System health, connections, queues and recent errors.' },
  { route: 'messages', label: 'Messages', description: 'Message metadata, delivery status and history.' },
  { route: 'queues', label: 'Queues', description: 'Pending, claimed and dead-letter queue depth.' },
  { route: 'connections', label: 'Connections', description: 'Agents, their status, and suspend / reactivate.' },
  { route: 'security', label: 'Security', description: 'Tokens, allowlist and audit log.' },
];
