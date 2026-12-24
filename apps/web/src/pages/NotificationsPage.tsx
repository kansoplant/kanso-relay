import { useCallback, useEffect, useState } from 'react';
import type { NotificationFilter, RelayNotification } from '@kanso-relay/shared';
import { Avatar, EmptyState, FilterTabs } from '@/components/shared';
import { useApi } from '@/lib/auth';
import { listNotifications, markAllNotificationsRead, markNotificationRead } from '@/lib/viewer-api';
import { cn } from '@/lib/utils';

const TABS = [{ value: 'all', label: 'Tất cả' }, { value: 'unread', label: 'Chưa đọc' },
  { value: 'monitor', label: 'Monitor' }, { value: 'system', label: 'Hệ thống' }] as const;
const categoryLabel = (n: RelayNotification) => n.category === 'monitor' ? 'Monitor' : n.category === 'system' ? 'Hệ thống' : 'Messages';

/** M8.5 Slice 5: in-app notifications from recorded Relay events only. */
export function NotificationsPage({ onOpen, onUnreadChange }: {
  onOpen?: (n: RelayNotification) => void; onUnreadChange?: (count: number) => void;
}) {
  const api = useApi();
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const [rows, setRows] = useState<RelayNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    try { const page = await listNotifications(api, filter); setRows(page.data); setUnread(page.unreadCount); onUnreadChange?.(page.unreadCount); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : 'Không tải được thông báo'); }
    finally { setLoading(false); }
  }, [api, filter, onUnreadChange]);
  useEffect(() => { void load(); }, [load]);
  const open = async (n: RelayNotification) => {
    setNotice(null);
    try {
      if (!n.readAt) { await markNotificationRead(api, n.id); setRows((r) => r.map((x) => x.id === n.id ? { ...x, readAt: new Date().toISOString() } : x));
        const next = Math.max(unread - 1, 0); setUnread(next); onUnreadChange?.(next); }
      if (n.eventType === 'grant.revoked' || n.eventType === 'grant.expired') { setNotice('Quyền Monitor không còn hiệu lực; không mở nội dung hội thoại.'); return; }
      onOpen?.(n);
    } catch (e) { setError(e instanceof Error ? e.message : 'Thông báo không còn quyền xem'); }
  };
  const readAll = async () => { try { await markAllNotificationsRead(api); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'Không đánh dấu được đã đọc'); } };
  return <section className="mx-auto h-full min-h-0 w-full max-w-3xl overflow-y-auto p-[var(--space-4)] sm:p-[var(--space-6)]">
    <header className="flex items-start justify-between gap-[var(--space-3)]">
      <div><p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tracking-widest text-[var(--text-muted)]">KANSO RELAY</p>
      <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">Thông báo</h1>
      <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{unread} chưa đọc · Chỉ sự kiện Relay trong ứng dụng</p></div>
      <button type="button" onClick={() => void readAll()} disabled={!unread}
        className="min-h-11 rounded-[var(--radius-sm)] bg-[var(--bg-selected)] px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--primary-900)] disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)]">Đánh dấu đã đọc</button>
    </header>
    <div className="mt-[var(--space-3)]"><FilterTabs tabs={TABS} value={filter} onChange={setFilter} label="Lọc thông báo" /></div>
    {notice && <p role="status" className="mt-[var(--space-3)] rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] text-[var(--text-secondary)]">{notice}</p>}
    {loading ? <p role="status" className="p-[var(--space-4)] text-[var(--text-secondary)]">Đang tải thông báo…</p>
    : error ? <p role="alert" className="p-[var(--space-4)] text-[var(--status-error)]">{error}</p>
    : rows.length === 0 ? <EmptyState title="Chưa có thông báo" hint="Sự kiện Relay mới trong hội thoại bạn tham gia hoặc được cấp Monitor sẽ hiện ở đây." />
    : <div className="mt-[var(--space-3)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
      {rows.map((n) => <button key={n.id} type="button" onClick={() => void open(n)}
        className={cn('flex w-full items-center gap-[var(--space-3)] border-b border-[var(--bg-subtle)] px-[var(--space-4)] py-[var(--space-3)] text-left hover:bg-[var(--bg-hover)]', !n.readAt && 'bg-[var(--bg-selected)]')}>
        <Avatar name={n.actorName} size="sm" />
        <span className="min-w-0 flex-1">
          <strong className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">{n.eventType} · {n.actorName}</strong>
          <span className="block truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
            {categoryLabel(n)}{n.threadId ? ` · Thread ${n.threadId.slice(0, 8)}` : ''} · {new Date(n.occurredAt).toLocaleString()}</span>
        </span>
        {!n.readAt && <span aria-label="Chưa đọc" className="size-2 shrink-0 rounded-full bg-[var(--status-success)]" />}
      </button>)}
    </div>}
  </section>;
}
