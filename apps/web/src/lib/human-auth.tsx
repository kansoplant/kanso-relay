/**
 * Human session state machine (M9 Slice 4): the cookie session is
 * the primary identity; GET /identity/routing decides landing and
 * gate. States: checking → anonymous | active(routing) | error.
 * A network error while checking is NOT a logout — it surfaces
 * with retry so context is not lost. When a human session is
 * active, any stored kv_/kr_ token is cleared: one identity at a
 * time, rights never combine.
 *
 * ADR-0028: routing is re-checked every 30s and on focus/visible
 * so the 60-minute soft lock (and an unlock in another tab of the
 * same session) is reflected here; the poll is a plain read and
 * never counts as user activity server-side. While soft-locked,
 * the last known capabilities are preserved so the workspace
 * stays mounted under the lock overlay with context intact.
 *
 * 30s-flash fix Layer 1: every refresh carries a monotonic
 * generation and only the latest may commit — a slow poll that
 * resolves after a manual refresh, a lock, an identity/access
 * change or sign-out is dropped whole, success or error alike.
 * Silent polls coalesce onto an in-flight refresh instead of
 * stacking; a manual refresh (unlock/step-up/retry) always
 * starts and supersedes. Commits compare every DTO field
 * exhaustively inside the functional setState: an identical
 * poll returns the previous state object, so consumers do not
 * re-render and the workspace never rebuilds its adapter.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo,
  useRef, useState, type ReactNode,
} from 'react';
import {
  humanSessionApi, type HumanRoutingCapabilityDto,
  type IdentityCapabilitiesDto, type HumanSessionApi,
} from './human-session-api';
import {
  ADMIN_TOKEN_STORAGE_KEY, VIEWER_TOKEN_STORAGE_KEY,
} from './auth';
import {
  humanRoutingEqual, identityCapabilitiesEqual,
} from './human-auth-equality';

export type HumanAuthState =
  | { status: 'checking' }
  | { status: 'anonymous'; capabilities: IdentityCapabilitiesDto }
  | {
      status: 'active';
      capabilities: IdentityCapabilitiesDto;
      routing: HumanRoutingCapabilityDto;
    }
  | { status: 'error'; message: string };

export interface HumanAuth {
  state: HumanAuthState;
  api: HumanSessionApi;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const HumanAuthContext = createContext<HumanAuth | null>(null);

function clearStoredTokens(): void {
  try {
    sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(VIEWER_TOKEN_STORAGE_KEY);
  } catch {
    // sessionStorage unavailable: nothing stored to clear.
  }
}

export function HumanAuthProvider({
  children,
  api: injected,
}: {
  children: ReactNode;
  api?: HumanSessionApi;
}) {
  const api = useMemo(() => injected ?? humanSessionApi(), [injected]);
  const [state, setState] = useState<HumanAuthState>({ status: 'checking' });
  // Monotonic refresh generation: only the newest invocation may
  // commit. signOut and unmount also bump it, invalidating every
  // refresh already in flight.
  const generationRef = useRef(0);
  const inFlightRef = useRef<{
    generation: number; promise: Promise<void>;
  } | null>(null);
  const signingOutRef = useRef(0);

  const refresh = useCallback((silent = false): Promise<void> => {
    if (silent) {
      // Polls never stack and never supersede a manual refresh:
      // join the in-flight invocation while it is still current.
      if (signingOutRef.current > 0) return Promise.resolve();
      const inFlight = inFlightRef.current;
      if (inFlight && inFlight.generation === generationRef.current) {
        return inFlight.promise;
      }
    }
    const generation = ++generationRef.current;
    const isCurrent = () => generationRef.current === generation;
    const run = (async (): Promise<void> => {
      try {
        const [capabilities, routing] = await Promise.all([
          api.capabilities(),
          api.routing(),
        ]);
        if (!isCurrent()) return;
        if (routing) {
          clearStoredTokens();
          setState((prev) => {
            if (!isCurrent()) return prev;
            // Soft-lock merge first, equality after it: while
            // locked the workspace keeps its last known access
            // under the overlay, so a locked poll that changes
            // nothing else must not churn state either.
            const merged = routing.gate === 'session_locked_inactivity' &&
                prev.status === 'active' &&
                prev.routing.userId === routing.userId
              ? {
                  ...routing,
                  landing: prev.routing.landing,
                  canMessages: prev.routing.canMessages,
                  canSendMessage: prev.routing.canSendMessage,
                  canMonitor: prev.routing.canMonitor,
                  monitorScope: prev.routing.monitorScope,
                }
              : routing;
            if (prev.status === 'active' &&
                identityCapabilitiesEqual(prev.capabilities, capabilities) &&
                humanRoutingEqual(prev.routing, merged)) {
              return prev;
            }
            return { status: 'active', capabilities, routing: merged };
          });
        } else {
          setState((prev) => {
            if (!isCurrent()) return prev;
            if (prev.status === 'anonymous' &&
                identityCapabilitiesEqual(prev.capabilities, capabilities)) {
              return prev;
            }
            return { status: 'anonymous', capabilities };
          });
        }
      } catch (err) {
        if (!isCurrent()) return;
        // A failed background poll keeps the current screen; only
        // an explicit check surfaces the error state.
        const message = err instanceof Error
          ? err.message
          : 'Không kiểm tra được phiên đăng nhập.';
        setState((prev) => {
          if (!isCurrent()) return prev;
          if (silent && prev.status === 'active') return prev;
          if (prev.status === 'error' && prev.message === message) {
            return prev;
          }
          return { status: 'error', message };
        });
      }
    })();
    inFlightRef.current = { generation, promise: run };
    void run.finally(() => {
      if (inFlightRef.current?.generation === generation) {
        inFlightRef.current = null;
      }
    });
    return run;
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Unmount invalidates in-flight refreshes: no commit (and no
  // token clearing) from a provider that is already gone.
  useEffect(() => () => { generationRef.current += 1; }, []);

  const active = state.status === 'active';
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void refresh(true), 30_000);
    const onFocus = () => void refresh(true);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, refresh]);

  const signOut = useCallback(async (): Promise<void> => {
    // Invalidate first, before the server call: a poll or manual
    // refresh started earlier must never resurrect this session,
    // and polls stay out until the post-sign-out refresh commits.
    generationRef.current += 1;
    signingOutRef.current += 1;
    try {
      await api.signOut();
    } catch {
      // Server session may already be gone; local state still clears.
    }
    clearStoredTokens();
    signingOutRef.current -= 1;
    await refresh();
  }, [api, refresh]);

  const value = useMemo<HumanAuth>(
    () => ({ state, api, refresh, signOut }),
    [state, api, refresh, signOut]);
  return (
    <HumanAuthContext.Provider value={value}>
      {children}
    </HumanAuthContext.Provider>
  );
}

export function useHumanAuth(): HumanAuth {
  const ctx = useContext(HumanAuthContext);
  if (!ctx) {
    throw new Error('useHumanAuth must be used inside <HumanAuthProvider>');
  }
  return ctx;
}
