/**
 * Human session state machine (M9 Slice 4): the cookie session is
 * the primary identity; GET /identity/routing decides landing and
 * gate. States: checking → anonymous | active(routing) | error.
 * A network error while checking is NOT a logout — it surfaces
 * with retry so context is not lost. When a human session is
 * active, any stored kv_/kr_ token is cleared: one identity at a
 * time, rights never combine.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo,
  useState, type ReactNode,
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

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [capabilities, routing] = await Promise.all([
        api.capabilities(),
        api.routing(),
      ]);
      if (routing) {
        clearStoredTokens();
        setState({ status: 'active', capabilities, routing });
      } else {
        setState({ status: 'anonymous', capabilities });
      }
    } catch (err) {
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
