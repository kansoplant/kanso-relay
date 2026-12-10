import { useCallback, useEffect, useState } from 'react';
import type {
  AgentDto,
  AgentTokenDto,
  TokenIssueResponse,
  TokenScope,
} from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { OneTimeTokenBanner } from '@/components/OneTimeTokenBanner';
import { ApiError, type RelayApiClient } from '@/lib/api';
import { useApi } from '@/lib/auth';

export interface TokensPageProps {
  /** Injected client for tests; defaults to the session client. */
  client?: Pick<RelayApiClient, 'listAgents' | 'listAgentTokens' | 'issueToken' | 'rotateToken' | 'revokeToken'>;
}

type ConfirmTarget =
  | { kind: 'revoke'; token: AgentTokenDto }
  | { kind: 'rotate'; token: AgentTokenDto }
  | null;

function tokenStatus(token: AgentTokenDto): string {
  if (token.revokedAt) return 'revoked';
  if (token.rotatedAt) return 'rotated';
  if (token.expiresAt && new Date(token.expiresAt) <= new Date()) {
    return 'expired';
  }
  return 'active';
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

/**
 * Security — Tokens (rest.md §5.4).
 *
 * Lists only token metadata + prefix, never a hash or an old plaintext.
 * Issue/rotate show the new plaintext exactly once via
 * `OneTimeTokenBanner`. Revoke is idempotent server-side; rotate and
 * revoke both require confirmation.
 */
export function TokensPage({ client }: TokensPageProps) {
  const api = client ?? useApi();
  const [agents, setAgents] = useState<AgentDto[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>('');
  const [tokens, setTokens] = useState<AgentTokenDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scope, setScope] = useState<TokenScope>('messaging');
  const [expiresAt, setExpiresAt] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [oneTime, setOneTime] = useState<TokenIssueResponse | null>(null);
  const [rotatedFrom, setRotatedFrom] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget>(null);

  const loadTokens = useCallback(
    async (agentId: string) => {
      if (!agentId) {
        setTokens([]);
        setTotal(0);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const page = await api.listAgentTokens(agentId, { limit: 50 });
        setTokens(page.data);
        setTotal(page.total);
      } catch (err) {
        setError(
          err instanceof ApiError
            ? `${err.code}: ${err.message}`
            : 'Failed to load tokens.',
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
        if (page.data.length > 0) setSelectedAgentId(page.data[0].id);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof ApiError
            ? `${err.code}: ${err.message}`
            : 'Failed to load agents.',
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    void loadTokens(selectedAgentId);
  }, [selectedAgentId, loadTokens]);

  const selectedAgent = agents.find((a) => a.id === selectedAgentId);

  const handleIssue = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedAgentId) return;
    setIssuing(true);
    setError(null);
    try {
      const issued = await api.issueToken(selectedAgentId, {
        scope,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
      });
      setOneTime(issued);
      setRotatedFrom(null);
      setExpiresAt('');
      await loadTokens(selectedAgentId);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? `${err.code}: ${err.message}`
          : 'Failed to issue token.',
      );
    } finally {
      setIssuing(false);
    }
  };

  const handleConfirm = async () => {
    if (!confirm) return;
    const { kind, token } = confirm;
    setError(null);
    try {
      if (kind === 'revoke') {
        await api.revokeToken(token.id);
      } else {
        const rotated = await api.rotateToken(token.id);
        setOneTime(rotated);
        setRotatedFrom(rotated.rotatedTokenId);
      }
      await loadTokens(selectedAgentId);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? `${err.code}: ${err.message}`
          : `Failed to ${kind} token.`,
      );
    } finally {
      setConfirm(null);
    }
  };

  return (
    <section aria-label="Agent tokens" className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold text-neutral-900">
            Agent tokens
          </h2>
          <p className="text-sm text-neutral-500">
            Only the token prefix is ever listed. Plaintext is shown once,
            at issue or rotation.
          </p>
        </div>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Agent
          <select
            aria-label="Agent"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={selectedAgentId}
            onChange={(event) => {
              setOneTime(null);
              setSelectedAgentId(event.target.value);
            }}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.handle}
                {agent.status !== 'active' ? ` (${agent.status})` : ''}
              </option>
            ))}
          </select>
        </label>
      </div>

      {oneTime && (
        <OneTimeTokenBanner
          token={oneTime.token}
          tokenPrefix={oneTime.tokenPrefix}
          scope={oneTime.scope}
          rotatedFromTokenId={rotatedFrom}
          onDismiss={() => {
            setOneTime(null);
            setRotatedFrom(null);
          }}
        />
      )}

      {error && (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      <form
        onSubmit={handleIssue}
        className="grid grid-cols-1 gap-3 rounded-lg border border-neutral-200 p-4 md:grid-cols-[1fr_1fr_auto] md:items-end"
      >
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Scope
          <select
            aria-label="Token scope"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={scope}
            onChange={(event) => setScope(event.target.value as TokenScope)}
          >
            <option value="messaging">messaging</option>
            <option value="admin">admin</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Expires at (optional)
          <input
            aria-label="Token expiry"
            type="datetime-local"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={expiresAt}
            onChange={(event) => setExpiresAt(event.target.value)}
          />
        </label>
        <Button type="submit" disabled={issuing || !selectedAgentId}>
          {issuing ? 'Issuing…' : 'Issue token'}
        </Button>
      </form>

      {loading ? (
        <p className="text-sm text-neutral-500">Loading tokens…</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-600">
              <tr>
                <th className="px-3 py-2 font-medium">Prefix</th>
                <th className="px-3 py-2 font-medium">Scope</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Created</th>
                <th className="px-3 py-2 font-medium">Expires</th>
                <th className="px-3 py-2 font-medium">Last used</th>
                <th className="px-3 py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {tokens.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-4 text-center text-neutral-500">
                    No tokens for{' '}
                    {selectedAgent ? selectedAgent.handle : 'this agent'} yet.
                  </td>
                </tr>
              )}
              {tokens.map((token) => {
                const status = tokenStatus(token);
                return (
                  <tr key={token.id} className="border-t border-neutral-200">
                    <td className="px-3 py-2 font-mono text-xs">
                      {token.tokenPrefix}
                    </td>
                    <td className="px-3 py-2">{token.scope}</td>
                    <td className="px-3 py-2">
                      <span
                        className={
                          status === 'active'
                            ? 'rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-800'
                            : 'rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600'
                        }
                      >
                        {status}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-neutral-600">
                      {formatDate(token.createdAt)}
                    </td>
                    <td className="px-3 py-2 text-neutral-600">
                      {formatDate(token.expiresAt)}
                    </td>
                    <td className="px-3 py-2 text-neutral-600">
                      {formatDate(token.lastUsedAt)}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={status !== 'active'}
                          onClick={() =>
                            setConfirm({ kind: 'rotate', token })
                          }
                        >
                          Rotate
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={status === 'revoked'}
                          onClick={() =>
                            setConfirm({ kind: 'revoke', token })
                          }
                        >
                          Revoke
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-neutral-500">
        Showing {tokens.length} of {total} tokens.
      </p>

      <ConfirmDialog
        open={confirm?.kind === 'revoke'}
        title="Revoke token?"
        description={`Revoking ${confirm?.token.tokenPrefix ?? ''} takes effect immediately. The agent can no longer use this token; other tokens of the same agent are unaffected. Revoking an already-revoked token is a no-op.`}
        confirmLabel="Revoke token"
        onCancel={() => setConfirm(null)}
        onConfirm={handleConfirm}
      />
      <ConfirmDialog
        open={confirm?.kind === 'rotate'}
        title="Rotate token?"
        description={`Rotating ${confirm?.token.tokenPrefix ?? ''} issues a new token (shown once) and immediately revokes the old one. Update every place that uses the old token before it stops working.`}
        confirmLabel="Rotate token"
        onCancel={() => setConfirm(null)}
        onConfirm={handleConfirm}
      />
    </section>
  );
}
