/**
 * Metadata search state for the conversation list (loaded scope
 * only, M0.2), split out of `conversation-workspace.tsx` for
 * ES-21 headroom. Keyed by mode/identity/access/context epoch:
 * it survives opening a thread and coming back, but the stored
 * query is dropped in the render that first sees a new key, so
 * switching mode, entry or identity — or losing access — can
 * never resurrect a previous context's search text.
 */
import { useState } from 'react';

export function useWorkspaceSearch(queryKey: string) {
  const [queryState, setQueryState] = useState({ key: '', query: '' });
  if (queryState.key !== '' && queryState.key !== queryKey) {
    setQueryState({ key: '', query: '' });
  }
  const query = queryState.key === queryKey ? queryState.query : '';
  const setQuery = (next: string) =>
    setQueryState({ key: queryKey, query: next });
  return { query, setQuery };
}
