import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAgentToken, SettingsIssuedToken,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import type { StepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/**
 * Token state for one agent's detail dialog (S2). Issued plaintext
 * lives only in `issued` until dismissed — never persisted, and
 * cleared whenever the dialog switches agent or closes.
 */
export function useAgentTokens(
  api: IdentityApi, agentId: string | null, stepUp: StepUpCoordinator,
) {
  const [tokens, setTokens] = useState<SettingsAgentToken[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [issued, setIssued] = useState<SettingsIssuedToken | null>(null);
  const offsetRef = useRef(0);
  const { runWithStepUp } = stepUp;

  const load = useCallback(async () => {
    if (!agentId || !api.listSettingsAgentTokens) return;
    setLoading(true);
    setError(null);
    try {
      const page = await runWithStepUp(() =>
        api.listSettingsAgentTokens!(agentId, {
          limit: PAGE_SIZE, offset: 0,
        }));
      offsetRef.current = page.data.length;
      setTokens(page.data);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, agentId, runWithStepUp]);

  useEffect(() => {
    setIssued(null);
    setTokens([]);
    void load();
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!agentId || !api.listSettingsAgentTokens || busyId) return;
    setBusyId('more');
    try {
      const page = await runWithStepUp(() =>
        api.listSettingsAgentTokens!(agentId, {
          limit: PAGE_SIZE, offset: offsetRef.current,
        }));
      offsetRef.current += page.data.length;
      setTokens((prev) => [...prev, ...page.data]);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  }, [api, agentId, busyId, runWithStepUp]);

  const run = useCallback(async (
    id: string, fn: () => Promise<void>,
  ): Promise<boolean> => {
    if (busyId) return false;
    setBusyId(id);
    setError(null);
    try {
      await runWithStepUp(fn);
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }, [busyId, load, runWithStepUp]);

  const issue = useCallback(() => run('issue', async () => {
    setIssued(await api.issueSettingsAgentToken!(agentId!));
  }), [api, agentId, run]);

  const rotate = useCallback(
    (token: SettingsAgentToken) => run(token.id, async () => {
      setIssued(await api.rotateSettingsAgentToken!(token.id));
    }),
    [api, run],
  );

  const revoke = useCallback(
    (token: SettingsAgentToken) => run(token.id, async () => {
      await api.revokeSettingsAgentToken!(token.id);
    }),
    [api, run],
  );

  return {
    tokens, total, loading, error, busyId, issued,
    load, loadMore, issue, rotate, revoke,
    dismissIssued: () => setIssued(null),
  };
}
