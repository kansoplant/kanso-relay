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
  const stateRef = useRef(state);
  stateRef.current = state;

  const refresh = useCallback(async (silent = false): Promise<void> => {
    try {
      const [capabilities, routing] = await Promise.all([
        api.capabilities(),
        api.routing(),
      ]);
      if (routing) {
        clearStoredTokens();
        const prev = stateRef.current;
        const merged = routing.gate === 'session_locked_inactivity' &&
            prev.status === 'active' &&
            prev.routing.userId === routing.userId
          ? {
              ...routing,
              landing: prev.routing.landing,
              canMessages: prev.routing.canMessages,
              canMonitor: prev.routing.canMonitor,
              monitorScope: prev.routing.monitorScope,
            }
          : routing;
        setState({ status: 'active', capabilities, routing: merged });
      } else {
        setState({ status: 'anonymous', capabilities });
      }
    } catch (err) {
      // A failed background poll keeps the current screen; only an
      // explicit check surfaces the error state.
      if (silent && stateRef.current.status === 'active') return;
      setState({
        status: 'error',
        message: err instanceof Error
          ? err.message
          : 'Không kiểm tra được phiên đăng nhập.',
      });
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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
    try {
      await api.signOut();
    } catch {
      // Server session may already be gone; local state still clears.
    }
    clearStoredTokens();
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
