/**
 * 30s-flash fix Layer 1: identical poll keeps state identity
 * (no consumer re-render), generation guard on every commit
 * path (poll/manual/error/signOut), poll coalescing, and the
 * exhaustive DTO comparators.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  HumanAuthProvider, useHumanAuth, type HumanAuth,
  type HumanAuthState,
} from './human-auth';
import {
  humanRoutingEqual, identityCapabilitiesEqual,
} from './human-auth-equality';
import type {
  HumanRoutingCapabilityDto, HumanSessionApi,
  IdentityCapabilitiesDto,
} from './human-session-api';

const CAPS: IdentityCapabilitiesDto = {
  identityEnabled: true, mailEnabled: true,
  googleAvailable: true, viewerFallbackEnabled: true,
};

function routing(
  overrides: Partial<HumanRoutingCapabilityDto> = {},
): HumanRoutingCapabilityDto {
  return {
    userId: 'u1', email: 'owner@example.test', displayName: 'Owner',
    organizationId: 'org-1', role: 'owner', gate: 'ok',
    landing: 'monitor', canMessages: true, canSendMessage: true, canMonitor: true,
    monitorScope: 'agent-agent-default', ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res; reject = rej;
  });
  return { promise, resolve, reject };
}

interface Harness {
  api: HumanSessionApi;
  auth: () => HumanAuth;
  renders: () => number;
  setRouting: (
    impl: () => Promise<HumanRoutingCapabilityDto | null>) => void;
  routingCalls: () => number;
}

function harness(
  initial: HumanRoutingCapabilityDto | null = routing(),
): Harness {
  let routingImpl: () => Promise<HumanRoutingCapabilityDto | null> =
    async () => (initial ? { ...initial } : null);
  const routingFn = vi.fn(() => routingImpl());
  const api = {
    capabilities: vi.fn(async () => ({ ...CAPS })),
    routing: routingFn,
    signOut: vi.fn(async () => undefined),
  } as unknown as HumanSessionApi;
  let captured: HumanAuth | null = null;
  let renderCount = 0;
  function Probe() {
    captured = useHumanAuth();
    renderCount += 1;
    const state: HumanAuthState = captured.state;
    return (
      <p>{state.status}
        {state.status === 'active'
          ? `:${state.routing.userId}:${state.routing.gate}`
            + `:${state.routing.canMonitor}:${state.routing.displayName}`
          : ''}</p>
    );
  }
  render(
    <HumanAuthProvider api={api}><Probe /></HumanAuthProvider>);
  return {
    api,
    auth: () => {
      if (!captured) throw new Error('probe not mounted');
      return captured;
    },
    renders: () => renderCount,
    setRouting: (impl) => { routingImpl = impl; },
    routingCalls: () => routingFn.mock.calls.length,
  };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

describe('exhaustive DTO comparators', () => {
  it('identical values equal, every single field change breaks it', () => {
    expect(identityCapabilitiesEqual(CAPS, { ...CAPS })).toBe(true);
    expect(humanRoutingEqual(routing(), routing())).toBe(true);
    const capChanges: Array<Partial<IdentityCapabilitiesDto>> = [
      { identityEnabled: false }, { mailEnabled: false },
      { googleAvailable: false }, { viewerFallbackEnabled: false },
    ];
    for (const change of capChanges) {
      expect(identityCapabilitiesEqual(CAPS, { ...CAPS, ...change }))
        .toBe(false);
    }
    const routingChanges: Array<Partial<HumanRoutingCapabilityDto>> = [
      { userId: 'u2' }, { email: 'other@example.test' },
      { displayName: 'Other' }, { displayName: null },
      { organizationId: 'org-2' }, { organizationId: null },
      { role: 'admin' }, { role: null },
      { gate: 'session_locked_inactivity' },
      { landing: 'messages' }, { landing: null },
      { canMessages: false }, { canSendMessage: false },
      { canMonitor: false },
      { monitorScope: 'granted' },
    ];
    for (const change of routingChanges) {
      expect(humanRoutingEqual(routing(), routing(change))).toBe(false);
    }
  });
});

describe('identical poll', () => {
  it('keeps state identity and does not re-render consumers', async () => {
    const h = harness();
    expect(await screen.findByText('active:u1:ok:true:Owner'))
      .toBeInTheDocument();
    const stateBefore = h.auth().state;
    const rendersBefore = h.renders();
    const callsBefore = h.routingCalls();
    // Focus poll returns fresh objects with identical values.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(h.routingCalls()).toBe(callsBefore + 1);
    expect(h.auth().state).toBe(stateBefore);
    expect(h.renders()).toBe(rendersBefore);
  });

  it('silent poll error keeps the active screen and identity', async () => {
    const h = harness();
    await screen.findByText('active:u1:ok:true:Owner');
    const stateBefore = h.auth().state;
    h.setRouting(async () => { throw new Error('network down'); });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(h.auth().state).toBe(stateBefore);
    expect(screen.getByText('active:u1:ok:true:Owner'))
      .toBeInTheDocument();
  });
});

describe('generation guard: late old result never wins', () => {
  it.each([
    ['locked', { gate: 'session_locked_inactivity' as const },
      'active:u1:session_locked_inactivity:true:Owner'],
    ['access-reduced', {
      canMonitor: false, monitorScope: 'none' as const,
    }, 'active:u1:ok:false:Owner'],
    ['identity-changed', { userId: 'u2', displayName: 'Other' },
      'active:u2:ok:true:Other'],
  ])('old success after newer %s commit is dropped',
    async (_label, overrides, expected) => {
      const h = harness();
      await screen.findByText('active:u1:ok:true:Owner');
      const slow = deferred<HumanRoutingCapabilityDto | null>();
      h.setRouting(() => slow.promise);
      let slowRefresh!: Promise<void>;
      act(() => { slowRefresh = h.auth().refresh(); });
      // Newer manual refresh commits first.
      h.setRouting(async () => routing(overrides));
      await act(async () => { await h.auth().refresh(); });
      expect(screen.getByText(expected)).toBeInTheDocument();
      // The older success lands late: it must not undo the newer
      // locked / reduced / different-identity state.
      await act(async () => {
        slow.resolve(routing());
        await slowRefresh;
      });
      expect(screen.getByText(expected)).toBeInTheDocument();
    });

  it('old error after newer success does not surface', async () => {
    const h = harness();
    await screen.findByText('active:u1:ok:true:Owner');
    const slow = deferred<HumanRoutingCapabilityDto | null>();
    h.setRouting(() => slow.promise);
    let slowRefresh!: Promise<void>;
    act(() => { slowRefresh = h.auth().refresh(); });
    h.setRouting(async () => routing({ displayName: 'Renamed' }));
    await act(async () => { await h.auth().refresh(); });
    expect(screen.getByText('active:u1:ok:true:Renamed'))
      .toBeInTheDocument();
    await act(async () => {
      slow.reject(new Error('late failure'));
      await slowRefresh;
    });
    expect(screen.getByText('active:u1:ok:true:Renamed'))
      .toBeInTheDocument();
  });

  it('signOut invalidates in-flight refresh and blocks polls',
    async () => {
      const h = harness();
      await screen.findByText('active:u1:ok:true:Owner');
      const slow = deferred<HumanRoutingCapabilityDto | null>();
      h.setRouting(() => slow.promise);
      let slowRefresh!: Promise<void>;
      act(() => { slowRefresh = h.auth().refresh(); });
      const signOutGate = deferred<void>();
      (h.api.signOut as ReturnType<typeof vi.fn>)
        .mockImplementation(() => signOutGate.promise);
      let signingOut!: Promise<void>;
      act(() => { signingOut = h.auth().signOut(); });
      // Polls during sign-out must not start a new request.
      const callsDuring = h.routingCalls();
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(h.routingCalls()).toBe(callsDuring);
      // Post-sign-out refresh commits anonymous.
      h.setRouting(async () => null);
      await act(async () => {
        signOutGate.resolve();
        await signingOut;
      });
      expect(screen.getByText('anonymous')).toBeInTheDocument();
      // The pre-sign-out success lands late: no resurrection.
      await act(async () => {
        slow.resolve(routing());
        await slowRefresh;
      });
      expect(screen.getByText('anonymous')).toBeInTheDocument();
    });
});

describe('poll coalescing and manual supersede', () => {
  it('polls join in-flight refresh; manual starts and wins', async () => {
    const h = harness();
    await screen.findByText('active:u1:ok:true:Owner');
    const pollGate = deferred<HumanRoutingCapabilityDto | null>();
    h.setRouting(() => pollGate.promise);
    const callsBefore = h.routingCalls();
    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('focus'));
    });
    // Two poll triggers, one request.
    expect(h.routingCalls()).toBe(callsBefore + 1);
    // Manual refresh (unlock/step-up path) always starts.
    h.setRouting(async () => routing({ displayName: 'Manual' }));
    await act(async () => { await h.auth().refresh(); });
    expect(h.routingCalls()).toBe(callsBefore + 2);
    expect(screen.getByText('active:u1:ok:true:Manual'))
      .toBeInTheDocument();
    await act(async () => { pollGate.resolve(routing()); });
    await flush();
    expect(screen.getByText('active:u1:ok:true:Manual'))
      .toBeInTheDocument();
  });
});

describe('gate transitions', () => {
  it('ok -> locked (access preserved) -> unlock updates', async () => {
    const h = harness();
    await screen.findByText('active:u1:ok:true:Owner');
    // Server locked routing drops access fields; the merge keeps
    // last known access so the workspace stays mounted covered.
    h.setRouting(async () => routing({
      gate: 'session_locked_inactivity', landing: null,
      canMessages: false, canSendMessage: false,
      canMonitor: false, monitorScope: 'none',
    }));
    await act(async () => { await h.auth().refresh(); });
    expect(screen.getByText(
      'active:u1:session_locked_inactivity:true:Owner'))
      .toBeInTheDocument();
    const locked = h.auth().state;
    if (locked.status !== 'active') throw new Error('not active');
    expect(locked.routing.landing).toBe('monitor');
    expect(locked.routing.monitorScope).toBe('agent-agent-default');
    h.setRouting(async () => routing());
    await act(async () => { await h.auth().refresh(); });
    expect(screen.getByText('active:u1:ok:true:Owner'))
      .toBeInTheDocument();
    await waitFor(() => expect(h.auth().state.status).toBe('active'));
  });
});
