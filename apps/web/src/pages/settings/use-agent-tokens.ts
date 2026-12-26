import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAgentToken, SettingsIssuedToken,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import type { StepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/**
 * Token state isolated per agent (S2): every async response is
 * tagged with the agent it was requested for and dropped if the
 * panel has since switched agent, so a late list/issue/rotate
 * response for agent A can never render (or be copied) under
 * agent B. Issued plaintext lives only until dismissed.
 */
export function useAgentTokens(
  api: IdentityApi, agentId: string | null, stepUp: StepUpCoordinator,
  onChanged?: () => void | Promise<void>,
) {
  const [tokens, setTokens] = useState<SettingsAgentToken[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [issued, setIssued] = useState<SettingsIssuedToken | null>(null);
  const offsetRef = useRef(0);
  const agentRef = useRef(agentId);
  agentRef.current = agentId;
  const { runWithStepUp } = stepUp;
  const isCurrent = useCallback(
    (id: string | null) => id !== null && agentRef.current === id, [],
  );

  const load = useCallback(async () => {
    if (!agentId || !api.listSettingsAgentTokens) return;
    const requestedFor = agentId;
    setLoading(true);
    setError(null);
    try {
      const page = await runWithStepUp(() =>
        api.listSettingsAgentTokens!(requestedFor, {
          limit: PAGE_SIZE, offset: 0,
        }));
      if (!isCurrent(requestedFor)) return;
      offsetRef.current = page.data.length;
      setTokens(page.data.filter((t) => t.agentId === requestedFor));
      setTotal(page.total);
    } catch (err) {
      if (isCurrent(requestedFor)) setError(identityErrorMessage(err));
    } finally {
      if (isCurrent(requestedFor)) setLoading(false);
    }
  }, [api, agentId, isCurrent, runWithStepUp]);

  useEffect(() => {
    setIssued(null);
    setTokens([]);
    setTotal(0);
    setError(null);
    setBusyId(null);
    offsetRef.current = 0;
    void load();
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!agentId || !api.listSettingsAgentTokens || busyId) return;
    const requestedFor = agentId;
    setBusyId('more');
    try {
      const page = await runWithStepUp(() =>
        api.listSettingsAgentTokens!(requestedFor, {
          limit: PAGE_SIZE, offset: offsetRef.current,
        }));
      if (!isCurrent(requestedFor)) return;
      offsetRef.current += page.data.length;
      setTokens((prev) => [
        ...prev, ...page.data.filter((t) => t.agentId === requestedFor),
      ]);
      setTotal(page.total);
    } catch (err) {
      if (isCurrent(requestedFor)) setError(identityErrorMessage(err));
    } finally {
      if (isCurrent(requestedFor)) setBusyId(null);
    }
  }, [api, agentId, busyId, isCurrent, runWithStepUp]);

  const run = useCallback(async (
    id: string, fn: () => Promise<void>,
  ): Promise<boolean> => {
    if (!agentId || busyId) return false;
    const requestedFor = agentId;
    setBusyId(id);
    setError(null);
    try {
      await runWithStepUp(fn);
      // The mutation committed: let the parent list refresh its
      // code count even if the panel has since switched agent.
      void onChanged?.();
      if (!isCurrent(requestedFor)) return false;
      await load();
      return isCurrent(requestedFor);
    } catch (err) {
      if (isCurrent(requestedFor)) setError(identityErrorMessage(err));
      return false;
    } finally {
      if (isCurrent(requestedFor)) setBusyId(null);
    }
  }, [agentId, busyId, isCurrent, load, onChanged, runWithStepUp]);

  const issue = useCallback(() => run('issue', async () => {
    const result = await api.issueSettingsAgentToken!(agentId!);
    if (isCurrent(agentId) && result.agentId === agentId) {
      setIssued(result);
    }
  }), [api, agentId, isCurrent, run]);

  const rotate = useCallback(
    (token: SettingsAgentToken) => {
      if (token.agentId !== agentId) return Promise.resolve(false);
      return run(token.id, async () => {
        const result = await api.rotateSettingsAgentToken!(token.id);
        if (isCurrent(agentId) && result.agentId === agentId) {
          setIssued(result);
        }
      });
    },
    [api, agentId, isCurrent, run],
  );

  const revoke = useCallback(
    (token: SettingsAgentToken) => {
      if (token.agentId !== agentId) return Promise.resolve(false);
      return run(token.id, async () => {
        await api.revokeSettingsAgentToken!(token.id);
      });
    },
    [api, agentId, run],
  );

  return {
    tokens: tokens.filter((t) => t.agentId === agentId),
    total, loading, error, busyId,
    issued: issued && issued.agentId === agentId ? issued : null,
    load, loadMore, issue, rotate, revoke,
    dismissIssued: () => setIssued(null),
  };
}
