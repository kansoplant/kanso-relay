/**
 * Regression (Codex PR #54 P1): a late viewers response must
 * never overwrite the current thread/session — stale viewers
 * could let an observer of the wrong thread be revoked.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { OwnerObserverManager } from '@/lib/conversation-adapter';
import { useThreadViewers } from './use-thread-viewers';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
type Viewers = { viewers: ReturnType<typeof viewer>[]; canManageViewers: boolean };
const viewer = (id: string) => ({
  id: `g-${id}`, userId: id, threadId: 't1', threadTitle: null,
  threadKind: 'dm' as const, grantedByUserId: null, reason: null,
  expiresAt: null, revokedAt: null,
  createdAt: '2026-12-20T00:00:00Z', active: true,
  email: `${id}@example.com`, displayName: id, role: 'monitor' as const,
});

function managerWith(
  impl: (threadId: string) => Promise<unknown>,
): OwnerObserverManager {
  return {
    identityApi: {} as OwnerObserverManager['identityApi'],
    listThreadViewers: vi.fn(impl) as OwnerObserverManager['listThreadViewers'],
  };
}

describe('useThreadViewers generation guard', () => {
  it('late success for old thread does not overwrite new thread', async () => {
    const slow = deferred<Viewers>();
    const manager = managerWith((threadId) => threadId === 't1'
      ? slow.promise
      : Promise.resolve({ viewers: [viewer('u2')], canManageViewers: false }));
    const { result, rerender } = renderHook(
      ({ threadId }) => useThreadViewers(manager, threadId, true, 'id-1'),
      { initialProps: { threadId: 't1' } });
    rerender({ threadId: 't2' });
    await act(async () => undefined);
    expect(result.current.viewers.map((v) => v.userId)).toEqual(['u2']);
    await act(async () => {
      slow.resolve({ viewers: [viewer('u1')], canManageViewers: true });
    });
    expect(result.current.viewers.map((v) => v.userId)).toEqual(['u2']);
    expect(result.current.canManageViewers).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it('late error for old session does not surface on new session', async () => {
    const slow = deferred<Viewers>();
    let calls = 0;
    const manager = managerWith(() => {
      calls += 1;
      return calls === 1 ? slow.promise : new Promise<Viewers>(() => undefined);
    });
    const { result, rerender } = renderHook(
      ({ ctx }) => useThreadViewers(manager, 't1', true, ctx),
      { initialProps: { ctx: 'id-1' } });
    rerender({ ctx: 'id-2' });
    await act(async () => { slow.reject(new Error('stale failure')); });
    expect(result.current.error).toBeNull();
    expect(result.current.viewers).toEqual([]);
  });

  it('manual reload supersedes the in-flight load', async () => {
    const first = deferred<Viewers>();
    let calls = 0;
    const manager = managerWith(() => {
      calls += 1;
      return calls === 1 ? first.promise
        : Promise.resolve({ viewers: [viewer('u9')], canManageViewers: true });
    });
    const { result } = renderHook(
      () => useThreadViewers(manager, 't1', true, 'id-1'));
    await act(async () => { await result.current.load(); });
    expect(result.current.viewers.map((v) => v.userId)).toEqual(['u9']);
    await act(async () => {
      first.resolve({ viewers: [viewer('u1')], canManageViewers: false });
    });
    expect(result.current.viewers.map((v) => v.userId)).toEqual(['u9']);
    expect(result.current.canManageViewers).toBe(true);
  });

  it('disable and unmount drop pending responses', async () => {
    const slow = deferred<Viewers>();
    const manager = managerWith(() => slow.promise);
    const { result, rerender, unmount } = renderHook(
      ({ enabled }) => useThreadViewers(manager, 't1', enabled, 'id-1'),
      { initialProps: { enabled: true } });
    rerender({ enabled: false });
    await act(async () => {
      slow.resolve({ viewers: [viewer('u1')], canManageViewers: true });
    });
    expect(result.current.viewers).toEqual([]);
    expect(result.current.canManageViewers).toBe(false);
    expect(result.current.loading).toBe(false);
    unmount();
  });
});
