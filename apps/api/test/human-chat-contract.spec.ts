/**
 * Guards the human-chat test matrix itself (plan PR #102, ADR-0033).
 *
 * These are specification tests, not feature tests: the human send
 * path does not exist on main yet, so this spec pins the matrix the
 * backend contract owner must wire to simulated-data integration
 * tests at integration. It fails if a case is dropped, duplicated,
 * or edited into allowing what ADR-0033 forbids (sending outside
 * the actor's thread, across tenants, or through Monitor/admin).
 * When integration lands, each HC-* id maps to a real test and this
 * spec stays as the completeness check.
 */
import { HUMAN_CHAT_CASES, type HumanChatArea } from './human-chat-cases';

const AREAS: HumanChatArea[] = ['authorization', 'parity', 'retention'];

describe('human-chat test matrix (ADR-0033)', () => {
  it('has unique, well-formed case ids', () => {
    const ids = HUMAN_CHAT_CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^HC-[APR]\d{2}$/);
    }
  });

  it('covers authorization, parity and retention with no thin area', () => {
    for (const area of AREAS) {
      const cases = HUMAN_CHAT_CASES.filter((c) => c.area === area);
      expect(cases.length).toBeGreaterThanOrEqual(8);
      for (const c of cases) {
        expect(c.title.length).toBeGreaterThan(0);
        expect(c.given.length).toBeGreaterThan(0);
        expect(c.when.length).toBeGreaterThan(0);
        expect(c.expect.length).toBeGreaterThan(0);
        expect(c.tags.length).toBeGreaterThan(0);
      }
    }
  });

  it('never allows a send outside the actor thread or tenant', () => {
    for (const c of HUMAN_CHAT_CASES) {
      if (c.decision === 'allow') {
        expect(c.inThread).toBe(true);
        expect(c.sameTenant).toBe(true);
      }
    }
  });

  it('pins both Owner two-way in-thread decisions as allows', () => {
    const byId = new Map(HUMAN_CHAT_CASES.map((c) => [c.id, c]));
    // Human member -> agent member, and agent member -> human
    // member, strictly in the same thread (Owner, 2026-12-27).
    expect(byId.get('HC-A01')?.decision).toBe('allow');
    expect(byId.get('HC-A02')?.decision).toBe('allow');
    expect(byId.get('HC-A01')?.tags).toContain('human-to-agent');
    expect(byId.get('HC-A02')?.tags).toContain('agent-to-human');
    // Not Owner-only: a plain participant may send in their thread.
    expect(byId.get('HC-A03')?.decision).toBe('allow');
  });

  it('keeps Monitor and admin read-only in every tagged case', () => {
    const guarded = HUMAN_CHAT_CASES.filter(
      (c) => c.tags.includes('monitor') || c.tags.includes('admin'),
    );
    expect(guarded.length).toBeGreaterThanOrEqual(3);
    for (const c of guarded) {
      expect(c.decision).toBe('deny');
    }
  });

  it('covers the deny surface: non-member, cross-tenant, lifecycle, forgery', () => {
    const tags = new Set(HUMAN_CHAT_CASES.flatMap((c) => [...c.tags]));
    for (const tag of [
      'non-member',
      'cross-tenant',
      'lifecycle',
      'impersonation',
      'off-thread',
      'allowlist',
      'adapter-trust',
    ]) {
      expect(tags.has(tag)).toBe(true);
    }
    const denies = HUMAN_CHAT_CASES.filter((c) => c.decision === 'deny');
    expect(denies.length).toBeGreaterThanOrEqual(12);
  });

  it('covers parity: validation, idempotency, rate limit, audit, assets', () => {
    const tags = new Set(
      HUMAN_CHAT_CASES.filter((c) => c.area === 'parity').flatMap((c) => [
        ...c.tags,
      ]),
    );
    for (const tag of [
      'validation',
      'idempotency',
      'rate-limit',
      'audit',
      'asset',
      'migration',
      'regression',
    ]) {
      expect(tags.has(tag)).toBe(true);
    }
  });

  it('retention: ACK/lease/dead-letter never purge shared history', () => {
    const retention = HUMAN_CHAT_CASES.filter(
      (c) => c.area === 'retention',
    );
    const tags = new Set(retention.flatMap((c) => [...c.tags]));
    for (const tag of ['ack', 'lease', 'dead-letter', 'asset', 'timeline']) {
      expect(tags.has(tag)).toBe(true);
    }
    // Every retention case is an invariant, never an allow/deny:
    // transport events must not become deletion permission.
    for (const c of retention) {
      expect(c.decision).toBe('invariant');
    }
    // Agent-only TTL regression stays pinned beside the new rule.
    expect(tags.has('agent-only')).toBe(true);
  });
});
