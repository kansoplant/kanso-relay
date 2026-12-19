/**
 * Minimal in-memory fakes for TypeORM `DataSource` / `EntityManager` /
 * repositories, used by the service unit tests (no DB, no HTTP).
 *
 * Each repository mock is a bag of `jest.fn()`s with harmless defaults;
 * tests override the ones their scenario needs. `save` assigns a UUID
 * when the entity has none, mirroring `@PrimaryGeneratedColumn('uuid')`.
 * `create` returns its input (as a plain object).
 *
 * The same repo mocks are returned both from `dataSource.getRepository`
 * and from `manager.getRepository` inside `transaction`, so mutations
 * made in a transaction are observable by the test.
 */
import { randomUUID } from 'node:crypto';

export type MockRepo = Record<string, jest.Mock>;

function queryBuilderChain(): Record<string, jest.Mock> {
  const chain: Record<string, jest.Mock> = {};
  const self = () => chain;
  const methods = [
    'where',
    'andWhere',
    'orWhere',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
    'limit',
    'offset',
    'setLock',
    'leftJoinAndSelect',
    'innerJoinAndSelect',
    'select',
    'addSelect',
    'groupBy',
    'having',
    'delete',
    'update',
    'set',
  ];
  for (const m of methods) {
    chain[m] = jest.fn(self as unknown as (...args: unknown[]) => unknown);
  }
  chain.getMany = jest.fn(async () => []);
  chain.getOne = jest.fn(async () => null);
  chain.getCount = jest.fn(async () => 0);
  chain.getRawMany = jest.fn(async () => []);
  chain.getRawOne = jest.fn(async () => null);
  chain.execute = jest.fn(async () => ({ affected: 0, raw: [] }));
  return chain;
}

export function createMockRepo(): MockRepo {
  const assignIds = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(assignIds);
    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      if (!obj.id) obj.id = randomUUID();
      // Mirror @CreateDateColumn/@UpdateDateColumn defaults.
      if (!obj.createdAt) obj.createdAt = new Date();
      if (!obj.updatedAt) obj.updatedAt = new Date();
      return obj;
    }
    return value;
  };
  // One shared query-builder chain per repo, so tests can configure
  // `repo.createQueryBuilder().getMany` and the service sees it.
  const qb = queryBuilderChain();
  return {
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    findOneBy: jest.fn(async () => null),
    findAndCount: jest.fn(async () => [[], 0]),
    count: jest.fn(async () => 0),
    save: jest.fn(async (value: unknown) => assignIds(value)),
    create: jest.fn((value: unknown) => value),
    update: jest.fn(async () => ({ affected: 0 })),
    delete: jest.fn(async () => ({ affected: 0 })),
    createQueryBuilder: jest.fn(() => qb),
  };
}

export interface FakeDb {
  dataSource: {
    getRepository: jest.Mock;
    transaction: jest.Mock;
    query: jest.Mock;
  };
  manager: {
    getRepository: jest.Mock;
    query: jest.Mock;
  };
  repos: Map<unknown, MockRepo>;
  repoFor: (entity: unknown) => MockRepo;
}

export function createFakeDb(): FakeDb {
  const repos = new Map<unknown, MockRepo>();
  const repoFor = (entity: unknown): MockRepo => {
    let repo = repos.get(entity);
    if (!repo) {
      repo = createMockRepo();
      repos.set(entity, repo);
    }
    return repo;
  };
  const manager = {
    getRepository: jest.fn((entity: unknown) => repoFor(entity)),
    query: jest.fn(async () => []),
  };
  const dataSource = {
    getRepository: jest.fn((entity: unknown) => repoFor(entity)),
    transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
    query: jest.fn(async () => []),
  };
  return { dataSource, manager, repos, repoFor };
}

/** Fake policy checker: allow everything unless a test overrides it. */
export function createFakePolicy(allowed = true) {
  return { canMessage: jest.fn(async () => allowed) };
}

/** Fake audit logger: records calls, purges nothing by default. */
export function createFakeAudit() {
  return {
    log: jest.fn(async () => undefined),
    purgeExpired: jest.fn(async () => 0),
  };
}

/** Fake agent resolver backed by a handle -> agent map. */
export function createFakeAgents(
  agents: { id: string; handle: string; tenantId?: string }[],
) {
  const withTenant = agents.map((a) => ({ tenantId: '00000000-0000-4000-8000-000000000001', ...a }));
  const byHandle = new Map(withTenant.map((a) => [a.handle, a]));
  const byId = new Map(withTenant.map((a) => [a.id, a]));
  return {
    findByHandle: jest.fn(async (handle: string) => byHandle.get(handle) ?? null),
    findById: jest.fn(async (id: string) => byId.get(id) ?? null),
    findByIds: jest.fn(async (ids: string[]) => {
      const map = new Map<string, { id: string; handle: string }>();
      for (const id of ids) {
        const a = byId.get(id);
        if (a) map.set(id, a);
      }
      return map;
    }),
  };
}
