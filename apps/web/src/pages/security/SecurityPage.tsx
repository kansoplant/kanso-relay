import { useMemo, useState } from 'react';
import { TokensPage } from './TokensPage';
import { AllowlistPage } from './AllowlistPage';
import { AuditLogPage } from './AuditLogPage';
import { MonitorGrantsPage } from './MonitorGrantsPage';
import { ConnectionsPage } from '../ConnectionsPage';
import { MembersPage } from '../settings/MembersPage';
import type { ViewerRelayApiClient } from '@/lib/viewer-api';
import { createIdentityApi, type IdentityApi, type MemberRole } from '@/lib/identity-api';
import { useApi } from '@/lib/auth';

export interface SecurityPageProps {
  /** Injected client for tests; defaults to the session client. */
  client?: Pick<ViewerRelayApiClient, 'listAgents' | 'listAgentTokens' | 'issueToken' | 'rotateToken' | 'revokeToken' | 'listAllowlist' | 'addAllowlist' | 'removeAllowlist' | 'listAuditLogs' | 'listAdminThreads' | 'listViewerTokens' | 'issueViewerToken' | 'revokeViewerToken' | 'listViewerGrants' | 'grantViewerThread' | 'revokeViewerGrant'>;
  /** Injected identity client for the Members tab (tests). */
  identityApi?: IdentityApi;
  /** Caller tenant role when known; gates the Admin invite option. */
  currentRole?: MemberRole;
}

type SecurityTab = 'members' | 'agents' | 'tokens' | 'monitor' | 'allowlist' | 'audit';

const TABS: { id: SecurityTab; label: string }[] = [
  { id: 'members', label: 'Members' },
  { id: 'agents', label: 'Agents' },
  { id: 'tokens', label: 'Tokens' },
  { id: 'monitor', label: 'Monitor grants' },
  { id: 'allowlist', label: 'Allowlist' },
  { id: 'audit', label: 'Audit log' },
];

/**
 * Security section of the M4 dashboard (rest.md §5.4, §5.9, §5.10).
 *
 * Mounted by Worker A's shell. Layout is responsive by class: the tab
 * nav is a horizontally scrollable row on narrow screens and a fixed
 * left sidebar from the `lg` breakpoint; page grids stack on mobile
 * and split from `md`/`lg` (see the per-page classes). There is
 * deliberately no break-glass message-content view in this section —
 * `POST /admin/messages/:id/inspect` exists only as an API endpoint
 * (rest.md §5.8) and M4 intentionally ships no dashboard button for it.
 */
export function SecurityPage({ client, identityApi, currentRole }: SecurityPageProps) {
  const api = client ?? useApi();
  // Memoized: a fresh identity client per render would retrigger
  // MembersPage's initial load on every parent re-render.
  const membersApi = useMemo(
    () => identityApi ?? createIdentityApi(api as ViewerRelayApiClient),
    [identityApi, api],
  );
  const [tab, setTab] = useState<SecurityTab>('tokens');

  return (
    <div className="flex min-h-screen flex-col bg-[var(--bg-surface)] text-[var(--text-primary)] lg:flex-row">
      <nav
        aria-label="Security sections"
        className="flex gap-1 overflow-x-auto border-b border-[var(--border-default)] p-2 lg:w-56 lg:shrink-0 lg:flex-col lg:overflow-visible lg:border-b-0 lg:border-r lg:p-4"
      >
        <p className="hidden px-2 pb-2 text-xs font-semibold uppercase tracking-wide text-[var(--text-muted)] lg:block">
          Security
        </p>
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={
              tab === item.id
                ? 'shrink-0 rounded-[var(--radius-md)] bg-[var(--bg-selected)] px-3 py-2 text-left text-sm font-semibold text-[var(--primary-900)]'
                : 'shrink-0 rounded-[var(--radius-md)] px-3 py-2 text-left text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
            }
          >
            {item.label}
          </button>
        ))}
      </nav>
      <main className="min-w-0 flex-1 p-4 sm:p-6">
        {tab === 'members' && <MembersPage api={membersApi} currentRole={currentRole} />}
        {tab === 'agents' && <ConnectionsPage />}
        {tab === 'tokens' && <TokensPage client={api} />}
        {tab === 'monitor' && <MonitorGrantsPage client={api} />}
        {tab === 'allowlist' && <AllowlistPage client={api} />}
        {tab === 'audit' && <AuditLogPage client={api} />}
      </main>
    </div>
  );
}
