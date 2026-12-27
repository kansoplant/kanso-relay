/**
 * Agent picker state for the new-conversation dialog
 * (human-chat v0.1, Owner-only; ES-22: hook thinks).
 *
 * The Settings agents endpoint has limit/offset only, so the
 * hook loads EVERY page first (loadAllSettingsAgents:
 * limit=100, offset by records received, unique ids must
 * reach total) and only then searches client-side over the
 * complete list by display name, handle and job title. An
 * incomplete load (empty page before total, changing total,
 * duplicate row displacing an agent, any page error) is an
 * error state with retry and creation locked —
 * a truncated list is never offered as complete. Only active
 * agents are selectable; suspended agents never appear in
 * the results. One selected agent creates a DM, several
 * create a group; a create failure keeps the selection so
 * the Owner can retry without picking again.
 */
import {
  useCallback, useEffect, useMemo, useRef, useState,
} from 'react';
import type { ThreadDto } from '@kanso-relay/shared';
import type {
  OwnerNewConversationManager,
} from '@/lib/conversation-adapter';
import { agentNameParts } from '@/lib/display-name';
import { identityErrorMessage } from '@/lib/member-admin-api';
import {
  loadAllSettingsAgents, type SettingsAgent,
} from '@/lib/settings-agents-api';
import { foldSearchText } from './workspace-mode-state';

/** Main-line name for a picker row (handle when unnamed). */
export function pickerAgentName(agent: SettingsAgent): string {
  return agentNameParts(agent.displayName, agent.title).name
    ?? agent.handle;
}

/** Job-title subline for a picker row, when the agent has one. */
export function pickerAgentTitle(
  agent: SettingsAgent,
): string | null {
  return agentNameParts(agent.displayName, agent.title).title;
}

function matchesQuery(agent: SettingsAgent, needle: string): boolean {
  if (!needle) return true;
  const parts = agentNameParts(agent.displayName, agent.title);
  return [
    parts.name ?? '', agent.displayName ?? '', agent.handle,
    parts.title ?? '', agent.title ?? '',
  ].some((field) => foldSearchText(field).includes(needle));
}

export type AgentPickerStatus = 'loading' | 'ready' | 'error';

/** Server DTO bound: memberAgentHandles is capped at 50. */
export const MAX_PICKER_AGENTS = 50;

export function useAgentPicker(
  manager: OwnerNewConversationManager,
) {
  const [status, setStatus] =
    useState<AgentPickerStatus>('loading');
  const [agents, setAgents] = useState<SettingsAgent[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] =
    useState<string | null>(null);
  const seqRef = useRef(0);
  const managerRef = useRef(manager);
  managerRef.current = manager;

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setStatus('loading');
    setLoadError(null);
    try {
      const all = await loadAllSettingsAgents(
        (page) => managerRef.current.listAgents(page));
      if (seq !== seqRef.current) return;
      setAgents(all);
      setStatus('ready');
    } catch (err) {
      if (seq !== seqRef.current) return;
      // Any page failure means the list may be truncated:
      // say so plainly, lock creation, offer a full reload.
      const detail = identityErrorMessage(err);
      setLoadError(detail.includes('tải chưa đủ')
        ? 'Danh sách agent tải chưa đủ. Kiểm tra kết nối rồi thử tải lại.'
        : `Danh sách agent tải chưa đủ. ${detail}`);
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { seqRef.current += 1; };
  }, [load]);

  const activeAgents = useMemo(
    () => agents.filter((agent) => agent.status === 'active'),
    [agents]);
  const visibleAgents = useMemo(() => {
    const needle = foldSearchText(
      query.trim().replace(/^@/, ''));
    return activeAgents.filter(
      (agent) => matchesQuery(agent, needle));
  }, [activeAgents, query]);
  const selectedAgents = useMemo(() => {
    const byId = new Map(activeAgents.map((a) => [a.id, a]));
    return selectedIds
      .map((id) => byId.get(id))
      .filter((a): a is SettingsAgent => a !== undefined);
  }, [activeAgents, selectedIds]);

  const toggle = useCallback((agent: SettingsAgent) => {
    if (agent.status !== 'active') return;
    setCreateError(null);
    setSelectedIds((prev) => (prev.includes(agent.id)
      ? prev.filter((id) => id !== agent.id)
      : prev.length >= MAX_PICKER_AGENTS
        ? prev : [...prev, agent.id]));
  }, []);

  const canCreate = status === 'ready'
    && selectedAgents.length > 0 && !creating;

  /** Create the thread; null on failure (selection kept). */
  const create = useCallback(async (): Promise<ThreadDto | null> => {
    if (!canCreate) return null;
    setCreating(true);
    setCreateError(null);
    try {
      return await managerRef.current.createThread({
        kind: selectedAgents.length === 1 ? 'dm' : 'group',
        memberAgentHandles:
          selectedAgents.map((agent) => agent.handle),
      });
    } catch (err) {
      setCreateError(identityErrorMessage(err));
      return null;
    } finally {
      setCreating(false);
    }
  }, [canCreate, selectedAgents]);

  return {
    status, loadError, retryLoad: load,
    query, setQuery, visibleAgents,
    hasActiveAgents: activeAgents.length > 0,
    selectedIds, selectedAgents, toggle,
    atSelectionLimit: selectedAgents.length >= MAX_PICKER_AGENTS,
    creating, createError, canCreate, create,
  };
}
