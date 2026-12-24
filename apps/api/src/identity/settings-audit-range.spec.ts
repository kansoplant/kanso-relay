/**
 * Audit date-range boundary contract (visual S3, plan v0.6
 * mục 4): the Settings audit time filter is half-open
 * [from, to) — `from` inclusive, `to` EXCLUSIVE — in both the
 * memory store and the PostgreSQL store. The client derives
 * preset ranges (Hôm nay / 7 ngày / 30 ngày) from local day
 * starts converted to UTC, so the instants below are local
 * midnights in non-UTC zones, including a DST spring-forward
 * day whose local day is 23 hours long. A row exactly at `to`
 * belongs to the next local day and must not be returned; a
 * row at `to` − 1ms and a row exactly at `from` must be.
 */
import { IdentityStoreService } from './identity-store.service';
import {
  DEFAULT_ORGANIZATION_ID, makeFakeClock,
} from './identity.types';
import { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { MemorySettingsSecurityStore } from './memory-settings-security-store';
import { PgSettingsSecurityStore } from './pg-settings-security-store';

const ORG = DEFAULT_ORGANIZATION_ID;
const OWNER = { organizationId: ORG, userId: 'user-owner' };
const PAGE = { limit: 50, offset: 0 };

/**
 * Preset ranges as the client sends them: [local day start,
 * next local day start) in UTC. Asia/Ho_Chi_Minh is UTC+7, so
 * local 2026-12-24 starts 2026-12-23T17:00:00Z.
 */
const PRESETS = [
  {
    name: 'Hôm nay (1 ngày, Asia/Ho_Chi_Minh)',
    from: '2026-12-23T17:00:00.000Z',
    to: '2026-12-24T17:00:00.000Z',
  },
  {
    name: '7 ngày (Asia/Ho_Chi_Minh)',
    from: '2026-12-17T17:00:00.000Z',
    to: '2026-12-24T17:00:00.000Z',
  },
  {
    name: '30 ngày (Asia/Ho_Chi_Minh)',
    from: '2026-11-24T17:00:00.000Z',
    to: '2026-12-24T17:00:00.000Z',
  },
  {
    // America/New_York spring forward 2026-03-08: local day
    // start 05:00Z (EST), next local day start 04:00Z (EDT).
    name: 'Hôm nay DST (America/New_York, ngày 23 giờ)',
    from: '2026-03-08T05:00:00.000Z',
    to: '2026-03-09T04:00:00.000Z',
  },
] as const;

function memoryStore(): MemorySettingsSecurityStore {
  const identityStore = new IdentityStoreService(
    null, makeFakeClock(), [{
      organizationId: ORG, userId: 'user-owner',
      role: 'owner', status: 'active',
    }]);
  return new MemorySettingsSecurityStore(
    identityStore, new MemorySettingsAgentsStore(identityStore));
}

describe('settings audit half-open range [from, to)', () => {
  it.each(PRESETS)(
    'memory store: $name includes from and to−1ms, excludes to',
    async ({ from, to }) => {
      const store = memoryStore();
      const fromMs = Date.parse(from);
      const toMs = Date.parse(to);
      const seed = (label: string, ms: number) => store.seedAudit({
        tenantId: ORG, actor: 'human:user-owner',
        action: `boundary.${label}`, createdAt: new Date(ms),
      });
      seed('before-from', fromMs - 1);
      seed('at-from', fromMs);
      seed('before-to', toMs - 1);
      seed('at-to', toMs);

      const { rows, total } = await store.listAudit(
        OWNER, { from: new Date(from), to: new Date(to) }, PAGE);
      expect(rows.map((r) => r.action).sort()).toEqual([
        'boundary.at-from', 'boundary.before-to',
      ]);
      expect(total).toBe(2);
    },
  );

  it('memory store: to-only filter excludes a row exactly at to', async () => {
    const store = memoryStore();
    const to = new Date('2026-12-24T17:00:00.000Z');
    store.seedAudit({
      tenantId: ORG, actor: 'human:user-owner',
      action: 'boundary.before-to',
      createdAt: new Date(to.getTime() - 1),
    });
    store.seedAudit({
      tenantId: ORG, actor: 'human:user-owner',
      action: 'boundary.at-to', createdAt: to,
    });
    const { rows } = await store.listAudit(OWNER, { to }, PAGE);
    expect(rows.map((r) => r.action)).toEqual(['boundary.before-to']);
  });

  it('PostgreSQL store: query uses >= from and < to, never <= to', async () => {
    const clauses: string[] = [];
    const qb = {
      select: () => qb,
      where: (clause: string) => { clauses.push(clause); return qb; },
      andWhere: (clause: string) => { clauses.push(clause); return qb; },
      orderBy: () => qb,
      addOrderBy: () => qb,
      take: () => qb,
      skip: () => qb,
      getManyAndCount: async () => [[], 0],
    };
    const manager = {
      getRepository: (entity: { name: string }) =>
        entity.name === 'OrganizationMember'
          ? {
            findOne: async () => ({ status: 'active', role: 'owner' }),
          }
          : { createQueryBuilder: () => qb },
    };
    const dataSource = {
      transaction: (fn: (m: typeof manager) => Promise<unknown>) =>
        fn(manager),
    };
    const store = new PgSettingsSecurityStore(
      dataSource as never, null, null as never);
    await store.listAudit(OWNER, {
      from: new Date('2026-12-23T17:00:00.000Z'),
      to: new Date('2026-12-24T17:00:00.000Z'),
    }, PAGE);
    expect(clauses).toContain('audit.created_at >= :from');
    expect(clauses).toContain('audit.created_at < :to');
    expect(clauses.some((c) => c.includes('<= :to'))).toBe(false);
  });
});
