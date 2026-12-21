import { useEffect, useRef } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';

/**
 * Conversation-list scroll remembered per identity+mode:
 * Messages and Monitor keep separate positions, restored on
 * switch. Identity/access loss (contextEpoch bump) drops all
 * saved positions — scroll never carries across contexts.
 */
export function useListScroll(
  identityKey: string, mode: ViewerMode,
  contextEpoch: number, loaded: boolean,
) {
  const listRef = useRef<HTMLDivElement>(null);
  const saved = useRef(new Map<string, number>());
  const key = `${identityKey}:${mode}`;
  const epochSeen = useRef(contextEpoch);

  useEffect(() => {
    if (epochSeen.current !== contextEpoch) {
      epochSeen.current = contextEpoch;
      saved.current.clear();
      if (listRef.current) listRef.current.scrollTop = 0;
    }
  }, [contextEpoch]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = saved.current.get(key) ?? 0;
    // Restore on identity+mode switch (and first load); thread
    // reloads within a mode must not yank the position.
  }, [key, loaded]);

  return {
    listRef,
    onScroll: (e: React.UIEvent<HTMLDivElement>) =>
      saved.current.set(key, e.currentTarget.scrollTop),
  };
}
