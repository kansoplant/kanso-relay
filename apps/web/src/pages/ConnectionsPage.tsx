import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentDto, AgentStatus } from '@kanso-relay/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { Spinner } from '@/components/ui/tabs';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { ApiError } from '@/lib/api';
import { useApi, useAuth } from '@/lib/auth';
import { formatDateTime, formatRelativeTime } from '@/lib/format';

/**
 * Connections (M4, Worker A): agent list, detail, suspend / reactivate.
 *
 * Data sources (rest.md §5.3): `GET /admin/agents` (paginated, status
 * filter), `GET /admin/agents/:id`, `PATCH /admin/agents/:id`.
 * Suspending takes effect immediately server-side and is recorded in
 * the audit log there (`agent.suspend`); the UI only calls the API and
 * refreshes. There is no delete in MVP — suspend + token revoke is the
 * removal path.
 */

const PAGE_SIZE = 10;

type StatusFilter = 'all' | AgentStatus;

type ListState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ok'; agents: AgentDto[]; total: number };

function statusBadge(status: AgentStatus) {
  return status === 'active' ? (
    <Badge variant="success" dot>
      Active
    </Badge>
  ) : (
    <Badge variant="warning" dot>
      Suspended
    </Badge>
  );
}

export function ConnectionsPage() {
  const api = useApi();
  const { isAuthenticated } = useAuth();
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [offset, setOffset] = useState(0);
  const [list, setList] = useState<ListState>({ kind: 'loading' });
  // The selected agent is kept as an object (not just an id): after a
  // suspend the agent may leave the current page, but the detail — and
  // its confirmation notice — must stay open.
  const [selected, setSelected] = useState<AgentDto | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    if (!isAuthenticated) return;
    setList((prev) => (prev.kind === 'ok' ? prev : { kind: 'loading' }));
    try {
      const page = await api.listAgents({
        limit: PAGE_SIZE,
        offset,
        ...(filter === 'all' ? {} : { status: filter }),
      });
      if (!mountedRef.current) return;
      setList({ kind: 'ok', agents: page.data, total: page.total });
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.isUnauthorized) return;
      setList({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to load agents.',
      });
    }
  }, [api, isAuthenticated, filter, offset]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
    };
  }, [load]);

  // Changing the filter restarts pagination; selecting an agent that is
  // no longer on the page keeps its detail open until the operator closes it.
  const changeFilter = (value: string) => {
    setFilter(value as StatusFilter);
    setOffset(0);
  };

  if (list.kind === 'loading') return <PageLoading label="Loading connections" />;
  if (list.kind === 'error') {
    return <PageError message={list.message} onRetry={() => void load()} />;
  }

  const pageCount = Math.ceil(list.total / PAGE_SIZE);
  const pageIndex = Math.floor(offset / PAGE_SIZE);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Connections</h1>
        <p className="text-sm text-muted-foreground">
          Agents connected to the relay. Suspending an agent blocks its tokens immediately.
        </p>
      </div>

      <Tabs
        ariaLabel="Filter agents by status"
        value={filter}
        onValueChange={changeFilter}
        items={[
          { value: 'all', label: 'All', count: filter === 'all' ? list.total : undefined },
          { value: 'active', label: 'Active' },
          { value: 'suspended', label: 'Suspended' },
        ]}
      />

      {list.agents.length === 0 ? (
        <PageEmpty title="No agents found">
          {filter === 'all'
            ? 'No agents have been created yet.'
            : `No ${filter} agents.`}
        </PageEmpty>
      ) : (
        <Card>
          <CardContent className="pt-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Tên định danh</TableHead>
                  <TableHead>Display name</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.agents.map((agent) => (
                  <TableRow
                    key={agent.id}
                    className={selected?.id === agent.id ? 'bg-muted/50' : undefined}
                  >
                    <TableCell className="font-mono text-xs font-medium">{agent.handle}</TableCell>
                    <TableCell>{agent.displayName ?? '—'}</TableCell>
                    <TableCell>{statusBadge(agent.status)}</TableCell>
                    <TableCell className="tnum whitespace-nowrap">
                      {formatRelativeTime(agent.createdAt)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setSelected(agent)}
                        aria-label={`View ${agent.handle}`}
                      >
                        Details
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Pagination */}
      {pageCount > 1 && (
        <div className="flex items-center justify-between text-sm">
          <p className="text-muted-foreground">
            Page {pageIndex + 1} of {pageCount} · {list.total} agents
          </p>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={offset === 0}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={offset + PAGE_SIZE >= list.total}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {selected && (
        <AgentDetail
          agent={selected}
          onClose={() => setSelected(null)}
          onChanged={(updated) => {
            setSelected(updated);
            void load();
          }}
        />
      )}
    </div>
  );
}

function AgentDetail({
  agent,
  onClose,
  onChanged,
}: {
  agent: AgentDto;
  onClose: () => void;
  /** Called with the updated agent after a successful status change. */
  onChanged: (updated: AgentDto) => void;
}) {
  const api = useApi();
  const { isAuthenticated } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const target: AgentStatus = agent.status === 'active' ? 'suspended' : 'active';

  const apply = async () => {
    if (!isAuthenticated) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateAgent(agent.id, { status: target });
      setNotice(
        target === 'suspended'
          ? `${agent.handle} suspended. Its tokens are rejected immediately; the change is in the audit log.`
          : `${agent.handle} reactivated.`,
      );
      setConfirming(false);
      onChanged(updated);
    } catch (err) {
      if (err instanceof ApiError && err.isUnauthorized) return;
      setError(err instanceof Error ? err.message : 'Failed to update agent.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="font-mono text-sm">{agent.handle}</CardTitle>
            <CardDescription>{agent.displayName ?? 'No display name'}</CardDescription>
          </div>
          {statusBadge(agent.status)}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <dl className="grid grid-cols-1 gap-x-4 gap-y-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted-foreground">Agent ID</dt>
            <dd className="break-all font-mono text-xs">{agent.id}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Status</dt>
            <dd className="font-medium">{agent.status}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Created</dt>
            <dd className="tnum">{formatDateTime(agent.createdAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Last updated</dt>
            <dd className="tnum">{formatDateTime(agent.updatedAt)}</dd>
          </div>
        </dl>

        {notice && (
          <Alert>
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-wrap gap-2">
          {confirming ? (
            <>
              <span className="w-full text-sm">
                {target === 'suspended'
                  ? `Suspend ${agent.handle}? Its tokens stop working immediately.`
                  : `Reactivate ${agent.handle}? Its tokens work again.`}
              </span>
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => void apply()}>
                {busy && <Spinner />}
                {target === 'suspended' ? 'Confirm suspend' : 'Confirm reactivate'}
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </>
          ) : (
            <Button
              variant={agent.status === 'active' ? 'destructive' : 'default'}
              size="sm"
              onClick={() => setConfirming(true)}
            >
              {agent.status === 'active' ? 'Suspend agent' : 'Reactivate agent'}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close details
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Token management for this agent lives under Security. There is no delete in MVP —
          suspending plus revoking tokens is the removal path.
        </p>
      </CardContent>
    </Card>
  );
}
