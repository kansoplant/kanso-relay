import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuditLogDto, HealthResponse, QueueDepth } from '@kanso-relay/shared';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { ApiError } from '@/lib/api';
import { useApi, useAuth } from '@/lib/auth';
import { formatDateTime, formatRelativeTime, formatUptime } from '@/lib/format';
import { DEFAULT_POLL_INTERVAL_MS, usePoll } from '@/lib/use-poll';

/**
 * Overview (M4, Worker A): system health, connection counts, queue depth
 * and recent errors/retries — metadata only, no message content.
 *
 * Data sources (rest.md): `GET /health` (public), `GET /admin/agents`
 * (status totals), `GET /admin/queues` (depth), `GET /admin/audit-logs`
 * (recent failure/retry actions). Refreshes by polling every 12 s;
 * no WebSocket (ADR-0008).
 */

type OverviewState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | {
      kind: 'ok';
      health: HealthResponse;
      activeAgents: number;
      suspendedAgents: number;
      queues: QueueDepth;
      recentEvents: AuditLogDto[];
      updatedAt: Date;
    };

/** Audit actions that mean "error / retry" for the Overview summary. */
const FAILURE_ACTIONS = ['queue.dead_letter', 'queue.requeue_expired', 'auth.failed'];

function Stat({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Card>
      <CardContent className="pt-4">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="tnum mt-1 text-2xl font-semibold tracking-tight">{value}</p>
        {sub && <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  );
}

export function OverviewPage() {
  const api = useApi();
  const { isAuthenticated } = useAuth();
  const [state, setState] = useState<OverviewState>({ kind: 'loading' });
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const [health, active, suspended, queues, audit] = await Promise.all([
        api.getHealth(),
        api.listAgents({ status: 'active', limit: 1 }),
        api.listAgents({ status: 'suspended', limit: 1 }),
        api.getQueueDepth(),
        // Recent failure/retry events only; audit logs never contain
        // message content or tokens (rest.md §5.9).
        api.listAuditLogs({ limit: 10 }),
      ]);
      if (!mountedRef.current) return;
      setState({
        kind: 'ok',
        health,
        activeAgents: active.total,
        suspendedAgents: suspended.total,
        queues,
        recentEvents: audit.data.filter((entry) => FAILURE_ACTIONS.includes(entry.action)),
        updatedAt: new Date(),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      // 401 drops the session via the client's onUnauthorized; the
      // provider returns to the login screen.
      if (err instanceof ApiError && err.isUnauthorized) return;
      setState({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to load overview.',
      });
    }
  }, [api, isAuthenticated]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  usePoll(load, DEFAULT_POLL_INTERVAL_MS, isAuthenticated, [isAuthenticated]);

  if (state.kind === 'loading') return <PageLoading label="Loading overview" />;
  if (state.kind === 'error') {
    return (
      <PageError
        message={state.message}
        onRetry={() => {
          setState({ kind: 'loading' });
          void load();
        }}
      />
    );
  }

  const { health, queues } = state;
  const healthy = health.status === 'ok' && health.database === 'ok';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Overview</h1>
          <p className="text-sm text-muted-foreground">
            System health, connections and queues — updated{' '}
            {formatRelativeTime(state.updatedAt.toISOString())} (refreshes every 12 s).
          </p>
        </div>
        <Badge variant={healthy ? 'success' : 'warning'} dot>
          {healthy ? 'Healthy' : 'Degraded'}
        </Badge>
      </div>

      {/* System health */}
      <Card>
        <CardHeader>
          <CardTitle>System health</CardTitle>
          <CardDescription>
            Live status from <code className="tnum">GET /health</code> · version {health.version}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">Status</dt>
              <dd className="tnum font-medium">{health.status}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Database</dt>
              <dd className="tnum font-medium">{health.database}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Uptime</dt>
              <dd className="tnum font-medium">{formatUptime(health.uptimeSeconds)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Checked at</dt>
              <dd className="tnum font-medium">{formatDateTime(health.timestamp)}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      {/* Counts */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat
          label="Active agents"
          value={String(state.activeAgents)}
          sub={
            state.suspendedAgents > 0
              ? `${state.suspendedAgents} suspended`
              : 'No suspended agents'
          }
        />
        <Stat label="Pending in queue" value={String(queues.totalPending)} sub="awaiting claim" />
        <Stat label="Claimed" value={String(queues.totalClaimed)} sub="lease held by a worker" />
        <Stat
          label="Dead-letter"
          value={String(queues.totalDeadLetter)}
          sub="exceeded retry attempts"
        />
      </div>

      {/* Queue depth per agent */}
      <Card>
        <CardHeader>
          <CardTitle>Queue depth by agent</CardTitle>
          <CardDescription>Pending / claimed / dead-letter entries per recipient.</CardDescription>
        </CardHeader>
        <CardContent>
          {queues.byAgent.length === 0 ? (
            <PageEmpty title="No queued messages">All inboxes are empty.</PageEmpty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Agent</TableHead>
                  <TableHead className="text-right">Pending</TableHead>
                  <TableHead className="text-right">Claimed</TableHead>
                  <TableHead className="text-right">Dead-letter</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {queues.byAgent.map((row) => (
                  <TableRow key={row.agentId}>
                    <TableCell className="font-medium">{row.handle}</TableCell>
                    <TableCell className="tnum text-right">{row.pending}</TableCell>
                    <TableCell className="tnum text-right">{row.claimed}</TableCell>
                    <TableCell className="tnum text-right">{row.deadLetter}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Recent errors / retries */}
      <Card>
        <CardHeader>
          <CardTitle>Recent errors &amp; retries</CardTitle>
          <CardDescription>
            Dead-letter, requeue and failed-auth audit events (metadata only).
          </CardDescription>
        </CardHeader>
        <CardContent>
          {state.recentEvents.length === 0 ? (
            <PageEmpty title="No recent errors">Nothing dead-lettered or requeued lately.</PageEmpty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Event</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead>Target</TableHead>
                  <TableHead>When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.recentEvents.map((entry) => (
                  <TableRow key={entry.id}>
                    <TableCell>
                      <Badge
                        variant={entry.action === 'auth.failed' ? 'warning' : 'destructive'}
                      >
                        {entry.action}
                      </Badge>
                    </TableCell>
                    <TableCell>{entry.actor}</TableCell>
                    <TableCell className="max-w-40 truncate font-mono text-xs">
                      {entry.targetId ?? '—'}
                    </TableCell>
                    <TableCell className="tnum whitespace-nowrap">
                      {formatRelativeTime(entry.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
