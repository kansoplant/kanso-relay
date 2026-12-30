/** Per-mode conversation list state for the shared workspace. */
import type { ThreadDto, ViewerMode } from '@kanso-relay/shared';
import type { ThreadKindFilter } from '@/lib/conversation-adapter';

export interface ModeState {
  threads: ThreadDto[]; selected: string | null;
  pinned: string | null; kind: ThreadKindFilter; loaded: boolean;
  /** Kind the loaded threads/total actually belong to. */
  loadedKind: ThreadKindFilter | null;
  /** Server total for the current filter (not the loaded page size). */
  total: number;
}

export const emptyMode = (): ModeState => ({
  threads: [], selected: null, pinned: null, kind: 'all', loaded: false,
  loadedKind: null,
  total: 0,
});

export interface OpenThreadRequest {
  mode: ViewerMode; threadId: string; nonce: number;
}

export interface SelectThreadOptions {
  replace?: boolean;
  /** Mode the selection belongs to; stale-mode notifies are dropped. */
  mode?: ViewerMode;
}

/**
 * Desktop (list + timeline side by side) may auto-open the first
 * thread; below the md breakpoint the list is the landing screen,
 * matching the approved mobile sample. No matchMedia (tests/SSR)
 * counts as desktop.
 */
export function isWideViewport(): boolean {
  return typeof window.matchMedia !== 'function'
    || window.matchMedia('(min-width: 768px)').matches;
}

/**
 * True only when the loaded threads/total match the requested
 * kind. While a kind switch is in flight (or failed) the pane
 * must not present the previous kind's rows or total as current;
 * the old threads stay in state so selection/timeline survive.
 */
export function isCurrentList(state: ModeState): boolean {
  return state.loaded && state.loadedKind === state.kind;
}

/** Diacritic-insensitive fold for metadata search (tên/thành viên). */
export function foldSearchText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

/**
 * Loaded-scope metadata filter: matches the authorised member
 * names/labels already in the loaded list. Never message content,
 * never a server query — the UI labels this scope explicitly.
 */
export function filterThreadsByQuery<T extends { members: unknown[] }>(
  threads: T[], query: string, namesOf: (thread: T) => string[],
): T[] {
  const needle = foldSearchText(query.trim());
  if (!needle) return threads;
  return threads.filter((thread) =>
    namesOf(thread).some((name) =>
      foldSearchText(name).includes(needle)));
}
