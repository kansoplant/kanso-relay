import { useCallback, useEffect, useState } from 'react';
import type { AgentDto, ThreadDto } from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import { OneTimeTokenBanner } from '@/components/OneTimeTokenBanner';
import { describeApiError, type IssuedViewerTokenDto, type RelayApiClient, type ViewerGrantDto, type ViewerTokenDto } from '@/lib/api';
import { useApi } from '@/lib/auth';

export interface MonitorGrantsPageProps {
  client?: Pick<RelayApiClient, 'listAgents' | 'listAdminThreads' | 'listViewerTokens' | 'issueViewerToken' | 'revokeViewerToken' | 'listViewerGrants' | 'grantViewerThread' | 'revokeViewerGrant'>;
}
const active = (x: { revokedAt: string | null; expiresAt: string | null }) =>
  !x.revokedAt && (!x.expiresAt || new Date(x.expiresAt) > new Date());
const label = (t: ThreadDto) => `${t.kind === 'group' ? 'Nhóm' : 'Trực tiếp'}: ${t.members.map((m) => m.agentHandle).join(', ') || t.id}`;

/** Settings — Owner-only Monitor grants (M8.5 slice 6a, existing backend).
 * Admin delegation (ADR-0023 / slice 6b) is NOT enabled: backend OwnerGuard
 * rejects non-Owner callers; this page only surfaces that result. */
export function MonitorGrantsPage({ client }: MonitorGrantsPageProps) {
  const api = client ?? useApi();
  const [agents, setAgents] = useState<AgentDto[]>([]);
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [agentId, setAgentId] = useState('');
  const [tokens, setTokens] = useState<ViewerTokenDto[]>([]);
  const [tokenId, setTokenId] = useState('');
  const [grants, setGrants] = useState<ViewerGrantDto[]>([]);
  const [threadId, setThreadId] = useState('');
  const [reason, setReason] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [oneTime, setOneTime] = useState<IssuedViewerTokenDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadGrants = useCallback(async (id: string) => {
    setGrants(id ? await api.listViewerGrants(id) : []);
  }, [api]);
  const loadTokens = useCallback(async (id: string) => {
    const rows = id ? await api.listViewerTokens(id) : [];
    setTokens(rows);
    const first = rows.find(active)?.id ?? '';
    setTokenId(first);
    await loadGrants(first);
  }, [api, loadGrants]);

  useEffect(() => {
    Promise.all([api.listAgents({ limit: 100, status: 'active' }), api.listAdminThreads({ limit: 100 })])
      .then(async ([a, t]) => {
        setAgents(a.data); setThreads(t.data);
        if (t.data[0]) setThreadId(t.data[0].id);
        if (a.data[0]) { setAgentId(a.data[0].id); await loadTokens(a.data[0].id); }
      })
      .catch((e: unknown) => setError(describeApiError(e)));
  }, [api, loadTokens]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await fn(); } catch (e) { setError(describeApiError(e)); } finally { setBusy(false); }
  };
  const reasonOk = reason.trim().length >= 8;

  return (
    <section className="space-y-4">
      <header>
        <h2 className="text-lg font-semibold">Quyền giám sát Monitor</h2>
        <p className="text-sm text-neutral-600">Chỉ Owner cấp/thu hồi token xem và quyền từng hội thoại. Admin chưa được ủy quyền.</p>
      </header>
      {error && <p role="alert" className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      {oneTime && <OneTimeTokenBanner token={oneTime.token} tokenPrefix={oneTime.tokenPrefix} scope="viewer" onDismiss={() => setOneTime(null)} />}
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm">Danh tính xem
          <select aria-label="Danh tính xem" className="mt-1 w-full rounded border p-2" value={agentId}
            onChange={(e) => { setAgentId(e.target.value); void run(() => loadTokens(e.target.value)); }}>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.displayName} ({a.handle})</option>)}
          </select>
        </label>
        <label className="text-sm">Token xem
          <select aria-label="Token xem" className="mt-1 w-full rounded border p-2" value={tokenId}
            onChange={(e) => { setTokenId(e.target.value); void run(() => loadGrants(e.target.value)); }}>
            <option value="">Chưa có token đang hoạt động</option>
            {tokens.map((t) => <option key={t.id} value={t.id}>{t.tokenPrefix} · {active(t) ? 'đang hoạt động' : 'đã thu hồi/hết hạn'}</option>)}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !agentId} onClick={() => void run(async () => {
          const issued = await api.issueViewerToken(agentId, expiresAt ? new Date(expiresAt).toISOString() : undefined);
          setOneTime(issued); await loadTokens(agentId);
        })}>Cấp token xem mới</Button>
        <Button variant="outline" disabled={busy || !tokenId} onClick={() => void run(async () => {
          await api.revokeViewerToken(tokenId); await loadTokens(agentId);
        })}>Thu hồi token</Button>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="text-sm">Hội thoại
          <select aria-label="Hội thoại" className="mt-1 w-full rounded border p-2" value={threadId} onChange={(e) => setThreadId(e.target.value)}>
            {threads.map((t) => <option key={t.id} value={t.id}>{label(t)}</option>)}
          </select>
        </label>
        <label className="text-sm">Hết hạn (tuỳ chọn)
          <input aria-label="Hết hạn" type="datetime-local" className="mt-1 w-full rounded border p-2" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </label>
      </div>
      <label className="block text-sm">Lý do cấp/thu hồi (ít nhất 8 ký tự, ghi audit)
        <input aria-label="Lý do" className="mt-1 w-full rounded border p-2" value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <Button disabled={busy || !tokenId || !threadId || !reasonOk} onClick={() => void run(async () => {
        await api.grantViewerThread(tokenId, { threadId, reason: reason.trim(), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined });
        await loadGrants(tokenId);
      })}>Cấp quyền hội thoại</Button>
      <ul className="space-y-2">
        {grants.map((g) => (
          <li key={g.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3 text-sm">
            <span>{label(threads.find((t) => t.id === g.threadId) ?? ({ id: g.threadId, kind: 'dm', members: [] } as unknown as ThreadDto))} · {active(g) ? 'đang hoạt động' : 'đã thu hồi/hết hạn'} · {g.reason}</span>
            {active(g) && <Button size="sm" variant="outline" disabled={busy || !reasonOk} onClick={() => void run(async () => {
              await api.revokeViewerGrant(tokenId, g.threadId, reason.trim()); await loadGrants(tokenId);
            })}>Thu hồi quyền</Button>}
          </li>
        ))}
        {tokenId && grants.length === 0 && <li className="text-sm text-neutral-600">Chưa có quyền hội thoại nào.</li>}
      </ul>
    </section>
  );
}
