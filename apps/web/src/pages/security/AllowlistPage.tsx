import { useCallback, useEffect, useState } from 'react';
import type { AgentDto, AllowlistEntryDto } from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { ApiError, type RelayApiClient } from '@/lib/api';
import { useApi } from '@/lib/auth';

export interface AllowlistPageProps {
  /** Injected client for tests; defaults to the session client. */
  client?: Pick<RelayApiClient, 'listAgents' | 'listAllowlist' | 'addAllowlist' | 'removeAllowlist'>;
}

interface DeleteTarget {
  entry: AllowlistEntryDto;
}

/**
 * Security — Allowlist (rest.md §5.10, ADR-0009).
 *
 * Default-open semantics: a sender with NO allowlist rows may message
 * every active agent; once it has at least one row, only listed
 * recipients may be messaged. A suspended recipient can never be
 * messaged, and an agent can never message itself. Deleting a
 * non-existent row is a no-op (idempotent, returns `removed: false`).
 */
export function AllowlistPage({ client }: AllowlistPageProps) {
  const api = client ?? useApi();
  const [agents, setAgents] = useState<AgentDto[]>([]);
  const [entries, setEntries] = useState<AllowlistEntryDto[]>([]);
  const [total, setTotal] = useState(0);
  const [senderFilter, setSenderFilter] = useState<string>('');
  const [senderId, setSenderId] = useState('');
  const [recipientId, setRecipientId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const loadEntries = useCallback(
    async (senderAgentId: string) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.listAllowlist({
          limit: 50,
          senderAgentId: senderAgentId || undefined,
        });
        setEntries(page.data);
        setTotal(page.total);
      } catch (err) {
        setError(
          err instanceof ApiError
            ? `${err.code}: ${err.message}`
            : 'Failed to load allowlist.',
        );
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .listAgents({ limit: 100 })
      .then((page) => {
        if (cancelled) return;
        setAgents(page.data);
        if (page.data.length > 0) {
          setSenderId(page.data[0].id);
          // Default recipient to a different agent than the sender so
          // the form never proposes a self-allowlist (422) by default.
          setRecipientId(page.data[1]?.id ?? page.data[0].id);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof ApiError
            ? `${err.code}: ${err.message}`
            : 'Failed to load agents.',
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    void loadEntries(senderFilter);
  }, [senderFilter, loadEntries]);

  const handleAdd = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!senderId || !recipientId) return;
    setAdding(true);
    setError(null);
    try {
      await api.addAllowlist({ senderAgentId: senderId, recipientAgentId: recipientId });
      await loadEntries(senderFilter);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? `${err.code}: ${err.message}`
          : 'Failed to add allowlist row.',
      );
    } finally {
      setAdding(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setError(null);
    try {
      await api.removeAllowlist(
        deleteTarget.entry.senderAgentId,
        deleteTarget.entry.recipientAgentId,
      );
      await loadEntries(senderFilter);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? `${err.code}: ${err.message}`
          : 'Failed to remove allowlist row.',
      );
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <section aria-label="Allowlist" className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Allowlist</h2>
        <p className="text-sm text-neutral-500">
          Who may message whom. Admin only; every change is audit-logged.
        </p>
      </div>

      <div className="rounded-lg border border-neutral-200 bg-neutral-50 p-4 text-sm text-neutral-700">
        <p className="font-medium text-neutral-900">
          Default-open (ADR-0009)
        </p>
        <p className="mt-1">
          A sender with no allowlist rows may message every active agent.
          Once a sender has at least one row, only the listed recipients
          may be messaged. Suspended recipients can never be messaged, and
          an agent can never message itself.
        </p>
      </div>

      {error && (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      <form
        onSubmit={handleAdd}
        className="grid grid-cols-1 gap-3 rounded-lg border border-neutral-200 p-4 md:grid-cols-[1fr_1fr_auto] md:items-end"
      >
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Sender
          <select
            aria-label="Sender agent"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={senderId}
            onChange={(event) => setSenderId(event.target.value)}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.handle}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          May message (recipient)
          <select
            aria-label="Recipient agent"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={recipientId}
            onChange={(event) => setRecipientId(event.target.value)}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.handle}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" disabled={adding || !senderId || !recipientId}>
          {adding ? 'Adding…' : 'Add row'}
        </Button>
      </form>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <label className="flex flex-1 flex-col gap-1 text-sm font-medium text-neutral-700 sm:max-w-xs">
          Filter by sender
          <select
            aria-label="Filter by sender"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={senderFilter}
            onChange={(event) => setSenderFilter(event.target.value)}
          >
            <option value="">All senders</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.handle}
              </option>
            ))}
          </select>
        </label>
      </div>

      {loading ? (
        <p className="text-sm text-neutral-500">Loading allowlist…</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-600">
              <tr>
                <th className="px-3 py-2 font-medium">Sender</th>
                <th className="px-3 py-2 font-medium">Recipient</th>
                <th className="px-3 py-2 font-medium">Created</th>
                <th className="px-3 py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-neutral-500">
                    No allowlist rows — every sender is currently
                    default-open and may message every active agent.
                  </td>
                </tr>
              )}
              {entries.map((entry) => (
                <tr key={entry.id} className="border-t border-neutral-200">
                  <td className="px-3 py-2 font-mono text-xs">
                    {entry.senderHandle}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">
                    {entry.recipientHandle}
                  </td>
                  <td className="px-3 py-2 text-neutral-600">
                    {new Date(entry.createdAt).toLocaleString()}
                  </td>
                  <td className="px-3 py-2">
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => setDeleteTarget({ entry })}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-neutral-500">
        Showing {entries.length} of {total} rows.
      </p>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Remove allowlist row?"
        description={
          deleteTarget
            ? `Remove ${deleteTarget.entry.senderHandle} → ${deleteTarget.entry.recipientHandle}? If this was the sender's last row, the sender becomes default-open again and may message every active agent.`
            : ''
        }
        confirmLabel="Remove row"
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
      />
    </section>
  );
}
