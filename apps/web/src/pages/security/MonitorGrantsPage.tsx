import { useCallback, useEffect, useState } from 'react';
import { Select } from '@/components/ui/select';
import type { AgentDto, ThreadDto } from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import { OneTimeTokenBanner } from '@/components/OneTimeTokenBanner';
import { describeApiError } from '@/lib/api';
import type { IssuedViewerTokenDto, ViewerGrantDto, ViewerRelayApiClient, ViewerTokenDto } from '@/lib/viewer-api';
import { useApi } from '@/lib/auth';
import { memberLabelList } from '@/lib/display-name';

export interface MonitorGrantsPageProps {
  client?: Pick<ViewerRelayApiClient, 'listAgents' | 'listAdminThreads' | 'listViewerTokens' | 'issueViewerToken' | 'revokeViewerToken' | 'listViewerGrants' | 'grantViewerThread' | 'revokeViewerGrant'>;
}
const active = (x: { revokedAt: string | null; expiresAt: string | null }) =>
  !x.revokedAt && (!x.expiresAt || new Date(x.expiresAt) > new Date());
const labelCls = 'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]';
const inputCls = 'mt-[var(--space-1)] w-full rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]';
const label = (t: ThreadDto) => `${t.kind === 'group' ? 'Nhóm' : 'Trực tiếp'}: ${memberLabelList(t.members).join(', ') || t.id}`;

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
  const selectedToken = tokens.find((t) => t.id === tokenId);
  const tokenActive = !!selectedToken && active(selectedToken);

  return (
    <section className="space-y-[var(--space-4)]">
      <header>
        <h2 className="text-[length:var(--text-title3)] leading-[var(--leading-title3)] font-semibold text-[var(--text-primary)]">Quyền giám sát Monitor</h2>
        <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">Chỉ Chủ sở hữu cấp/thu hồi mã xem và quyền từng hội thoại. Quản trị chưa được ủy quyền.</p>
      </header>
      {error && <p role="alert" className="rounded-[var(--radius-md)] border border-[var(--status-error)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">{error}</p>}
      {oneTime && <OneTimeTokenBanner token={oneTime.token} tokenPrefix={oneTime.tokenPrefix} scope="viewer" onDismiss={() => setOneTime(null)} />}
      <div className="grid gap-[var(--space-3)] md:grid-cols-2">
        <label className={labelCls}>Danh tính xem
          <Select className="mt-[var(--space-1)]" aria-label="Danh tính xem" value={agentId}
            onChange={(e) => { setAgentId(e.target.value); void run(() => loadTokens(e.target.value)); }}>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.displayName} ({a.handle})</option>)}
          </Select>
        </label>
        <label className={labelCls}>Token xem
          <Select className="mt-[var(--space-1)]" aria-label="Token xem" value={tokenId}
            onChange={(e) => { setTokenId(e.target.value); void run(() => loadGrants(e.target.value)); }}>
            <option value="">Chưa có token đang hoạt động</option>
            {tokens.map((t) => <option key={t.id} value={t.id}>{t.tokenPrefix} · {active(t) ? 'đang hoạt động' : 'đã thu hồi/hết hạn'}</option>)}
          </Select>
        </label>
      </div>
      <div className="flex flex-wrap gap-[var(--space-2)]">
        <Button disabled={busy || !agentId} onClick={() => void run(async () => {
          const issued = await api.issueViewerToken(agentId, expiresAt ? new Date(expiresAt).toISOString() : undefined);
          setOneTime(issued); await loadTokens(agentId);
        })}>Cấp token xem mới</Button>
        <Button variant="outline" disabled={busy || !tokenActive} onClick={() => void run(async () => {
          await api.revokeViewerToken(tokenId); await loadTokens(agentId);
        })}>Thu hồi token</Button>
      </div>
      <div className="grid gap-[var(--space-3)] md:grid-cols-2">
        <label className={labelCls}>Hội thoại
          <Select className="mt-[var(--space-1)]" aria-label="Hội thoại" value={threadId} onChange={(e) => setThreadId(e.target.value)}>
            {threads.map((t) => <option key={t.id} value={t.id}>{label(t)}</option>)}
          </Select>
        </label>
        <label className={labelCls}>Hết hạn (tuỳ chọn)
          <input aria-label="Hết hạn" type="datetime-local" className={inputCls} value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
        </label>
      </div>
      <label className={`block ${labelCls}`}>Lý do cấp/thu hồi (ít nhất 8 ký tự, ghi audit)
        <input aria-label="Lý do" className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <Button disabled={busy || !tokenActive || !threadId || !reasonOk} onClick={() => void run(async () => {
        await api.grantViewerThread(tokenId, { threadId, reason: reason.trim(), expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined });
        await loadGrants(tokenId);
      })}>Cấp quyền hội thoại</Button>
      <ul className="space-y-[var(--space-2)]">
        {grants.map((g) => (
          <li key={g.id} className="flex flex-wrap items-center justify-between gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
            <span>{label(threads.find((t) => t.id === g.threadId) ?? ({ id: g.threadId, kind: 'dm', members: [] } as unknown as ThreadDto))} · {active(g) ? 'đang hoạt động' : 'đã thu hồi/hết hạn'} · {g.reason}</span>
            {active(g) && <Button size="sm" variant="outline" disabled={busy || !reasonOk} onClick={() => void run(async () => {
              await api.revokeViewerGrant(tokenId, g.threadId, reason.trim()); await loadGrants(tokenId);
            })}>Thu hồi quyền</Button>}
          </li>
        ))}
        {tokenId && grants.length === 0 && <li className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">Chưa có quyền hội thoại nào.</li>}
      </ul>
    </section>
  );
}
