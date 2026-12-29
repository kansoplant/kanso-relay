import { MessageStatus } from '../database/entities/message.entity';
import { RetentionService } from './retention.service';
import { createFakeAudit } from '../testing/fake-datasource';

const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-07T12:00:00.000Z');

interface Row {
  id: string;
  status: MessageStatus;
  expiresAt: Date;
  createdAt: Date;
  expiredAt?: Date | null;
  tenantId?: string;
}

function statusFilter(where: { status?: unknown }): MessageStatus[] | null {
  const s = where?.status as
    | MessageStatus
    | { value?: MessageStatus[] }
    | undefined;
  if (!s) return null;
  if (typeof s === 'object' && 'value' in s && Array.isArray(s.value)) {
    return s.value as MessageStatus[];
  }
  return [s as MessageStatus];
}

/**
 * Does one row match a TypeORM `where` criteria object, as the
 * database would evaluate it? Supports the shapes RetentionService
 * uses: `id: In([...])`, `status` (plain or `In([...])`),
 * `expiresAt: LessThanOrEqual(date)`, `expiredAt: IsNull()` /
 * `LessThanOrEqual(date)`, and a criteria ARRAY (OR of objects, as
 * the expired-purge step passes since Review V2 6.4).
 */
function matchesCriteria(
  row: Row,
  criteria: Record<string, unknown> | Record<string, unknown>[],
): boolean {
  if (Array.isArray(criteria)) {
    return criteria.some((c) => matchesCriteria(row, c));
  }
  const id = criteria.id as { value?: string[] } | undefined;
  if (id && Array.isArray(id.value) && !id.value.includes(row.id)) {
    return false;
  }
  if (criteria.tenantId && row.tenantId !== criteria.tenantId) return false;
  const wanted = statusFilter(criteria as { status?: unknown });
  if (wanted && !wanted.includes(row.status)) return false;
  const expiresAt = criteria.expiresAt as { value?: Date } | undefined;
  if (expiresAt?.value instanceof Date && row.expiresAt > expiresAt.value) {
    return false;
  }
  const expiredAt = criteria.expiredAt as
    | { type?: string; value?: Date }
    | undefined;
  if (expiredAt) {
    if (expiredAt.type === 'isNull') {
      if (row.expiredAt != null) return false;
    } else if (expiredAt.value instanceof Date) {
      if (row.expiredAt == null || row.expiredAt > expiredAt.value) {
        return false;
      }
    }
  }
  return true;
}


/**
 * S1: message purge is one raw DELETE ... NOT EXISTS (attempts).
 * The fake evaluates its params against the same row store the
 * repository fake uses, as PostgreSQL would.
 */
function purgeMessagesQuery(
  repo: { rows?: Row[] },
  sql: string,
  params: unknown[],
): [unknown, number] | null {
  if (!sql.includes('DELETE FROM messages')) return null;
  const [status, tenantId, expiresBefore, expiredBefore] = params as [
    MessageStatus,
    string | null,
    Date | null,
    Date | null,
  ];
  const rows = repo.rows ?? [];
  let affected = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.status !== status) continue;
    if (tenantId && row.tenantId !== tenantId) continue;
    if (expiresBefore && row.expiresAt > expiresBefore) continue;
    if (
      expiredBefore &&
      row.expiredAt != null &&
      row.expiredAt > expiredBefore
    ) {
      continue;
    }
    rows.splice(i, 1);
    affected++;
  }
  return [[], affected];
}

/**
 * Fake DataSource for RetentionService since Review V2 6.4: runOnce
 * executes in a transaction holding a pg advisory try-lock, so the
 * fake provides `transaction(cb)` with a manager whose `query`
 * answers the lock probe and whose `getRepository` returns the fake
 * message repo. `locked: false` simulates a concurrent run.
 */
function createDataSource(
  repo: unknown,
  locked = true,
): { dataSource: never; lockQuery: jest.Mock } {
  const lockQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
    const purge = purgeMessagesQuery(repo as { rows?: Row[] }, sql, params);
    if (purge) return purge;
    if (sql.includes('pg_try_advisory_xact_lock')) return [{ locked }];
    // Decision-card retention: TypeORM UPDATE/DELETE ... RETURNING
    // yields [rows, count]; the purge candidate SELECT yields rows.
    if (/^\s*(UPDATE|DELETE)/.test(sql)) return [[], 0];
    return [];
  });
  const manager = {
    getRepository: jest.fn(() => repo),
    query: lockQuery,
  };
  const dataSource = {
    getRepository: jest.fn(() => repo),
    transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)),
  };
  return { dataSource: dataSource as never, lockQuery };
}

/**
 * Fake DataSource modelling PostgreSQL advisory xact-lock semantics
 * across concurrent transactions: exclusive conflicts with shared
 * and exclusive holders of the same key; shared holders coexist.
 * Locks release when the transaction callback settles.
 */
function createLockingDataSource(repo: unknown): { dataSource: never } {
  const holders = new Map<string, { shared: number; exclusive: boolean }>();
  const entry = (key: string) => {
    let e = holders.get(key);
    if (!e) holders.set(key, (e = { shared: 0, exclusive: false }));
    return e;
  };
  const dataSource = {
    getRepository: jest.fn(() => repo),
    transaction: jest.fn(async (cb: (m: unknown) => unknown) => {
      const mine: { key: string; shared: boolean }[] = [];
      const manager = {
        getRepository: jest.fn(() => repo),
        query: jest.fn(async (sql: string, params: string[]) => {
          const purge = purgeMessagesQuery(
            repo as { rows?: Row[] },
            sql,
            params as unknown[],
          );
          if (purge) return purge;
          if (!sql.includes('pg_try_advisory_xact_lock')) {
            if (/^\s*(UPDATE|DELETE)/.test(sql)) return [[], 0];
            return [];
          }
          const shared = sql.includes('pg_try_advisory_xact_lock_shared');
          const e = entry(params[0]);
          const locked = shared
            ? !e.exclusive
            : !e.exclusive && e.shared === 0;
          if (locked) {
            if (shared) e.shared++;
            else e.exclusive = true;
            mine.push({ key: params[0], shared });
          }
          return [{ locked }];
        }),
      };
      try {
        return await cb(manager);
      } finally {
        for (const { key, shared } of mine) {
          const e = entry(key);
          if (shared) e.shared--;
          else e.exclusive = false;
        }
      }
    }),
  };
  return { dataSource: dataSource as never };
}

/**
 * Array-backed fake Message repository: `find`/`update`/`delete` behave
 * like the real ones for the shapes RetentionService uses — including
 * SQL-side `status` + `expiresAt` predicates (rows that do not match
 * the predicate are left untouched, as the database would leave them).
 */
function createMessageRepo(rows: Row[]) {
  const find = jest.fn(async (opts: { where?: { status?: unknown } }) => {
    const wanted = statusFilter(opts.where ?? {});
    return rows.filter((r) => !wanted || wanted.includes(r.status));
  });
  const update = jest.fn(
    async (
      criteria: Record<string, unknown> | Record<string, unknown>[],
      patch: Partial<Row>,
    ) => {
      let affected = 0;
      for (const row of rows) {
        if (matchesCriteria(row, criteria)) {
          Object.assign(row, patch);
          affected++;
        }
      }
      return { affected };
    },
  );
  const del = jest.fn(
    async (criteria: Record<string, unknown> | Record<string, unknown>[]) => {
    let affected = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (matchesCriteria(rows[i], criteria)) {
        rows.splice(i, 1);
        affected++;
      }
    }
      return { affected };
    },
  );
  return { rows, repo: { rows, find, update, delete: del } };
}

describe('RetentionService (mocked repositories)', () => {
  it('marks overdue un-acked messages expired first, purges them on the next run', async () => {
    const rows: Row[] = [
      {
        id: 'm-unacked-old',
        status: MessageStatus.Queued,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
      },
      {
        id: 'm-fresh',
        status: MessageStatus.Queued,
        expiresAt: new Date(NOW.getTime() + 6 * DAY),
        createdAt: new Date(NOW.getTime()),
      },
    ];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit();
    audit.purgeExpired.mockResolvedValue(2);
    const { dataSource } = createDataSource(repo);
    const service = new RetentionService(dataSource, audit as never);

    const first = await service.runOnce(NOW);
    expect(first.skipped).toBe(false);
    expect(first.markedExpired).toBe(1);
    expect(first.purgedExpired).toBe(0);
    const marked = rows.find((r) => r.id === 'm-unacked-old');
    expect(marked?.status).toBe('expired');
    expect(marked?.expiredAt).toEqual(NOW); // mark is stamped (6.4)
    expect(rows).toHaveLength(2); // expired state exists before purge

    // 6.4: an immediate second run must NOT purge the just-marked row
    // (minimum one retention interval in the `expired` state).
    const second = await service.runOnce(NOW);
    expect(second.markedExpired).toBe(0);
    expect(second.purgedExpired).toBe(0);
    expect(rows.find((r) => r.id === 'm-unacked-old')).toBeDefined();

    // A run one interval later purges it.
    const later = new Date(NOW.getTime() + DAY + 1000);
    const third = await service.runOnce(later);
    expect(third.markedExpired).toBe(0);
    expect(third.purgedExpired).toBe(1);
    expect(rows.find((r) => r.id === 'm-unacked-old')).toBeUndefined();
    expect(audit.purgeExpired).toHaveBeenCalledWith(later, undefined);
  });

  it('purges acked and dead-letter messages past their TTL', async () => {
    const rows: Row[] = [
      {
        id: 'm-acked-old',
        status: MessageStatus.Acked,
        expiresAt: new Date(NOW.getTime() - 3600 * 1000),
        createdAt: new Date(NOW.getTime() - 3 * DAY),
      },
      {
        id: 'm-dead-old',
        status: MessageStatus.DeadLetter,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 15 * DAY),
      },
      {
        id: 'm-acked-fresh',
        status: MessageStatus.Acked,
        expiresAt: new Date(NOW.getTime() + 12 * 3600 * 1000),
        createdAt: new Date(NOW.getTime() - DAY),
      },
    ];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit();
    const { dataSource } = createDataSource(repo);
    const service = new RetentionService(dataSource, audit as never);

    const res = await service.runOnce(NOW);
    expect(res.purgedAcked).toBe(1);
    expect(res.purgedDeadLetter).toBe(1);
    expect(res.markedExpired).toBe(0);
    expect(rows.map((r) => r.id)).toEqual(['m-acked-fresh']);
  });

  /**
   * CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.5 (repro-first):
   * expiry filtering must happen SQL-side. The old implementation
   * `find`s every row of a status and filters `expiresAt <= now` in
   * JS, so with 100 future-expiry + 10 overdue rows it loads all 110
   * into memory. The fixed service must never `find` message rows
   * for retention and must pass an `expiresAt` predicate (a TypeORM
   * `LessThanOrEqual(now)` operator) on every status update/delete
   * that depends on expiry. The step-1 purge is the exception: it
   * filters on `status = expired` plus the `expired_at` age guard
   * (Review V2 6.4), not on `expires_at`.
   */
  it('4.5: expiry filtering is SQL-side — no find, expiresAt predicate on update/delete', async () => {
    const rows: Row[] = [
      {
        id: 'm-already-expired',
        status: MessageStatus.Expired,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
      },
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `m-future-${i}`,
        status: MessageStatus.Queued,
        expiresAt: new Date(NOW.getTime() + 6 * DAY),
        createdAt: new Date(NOW.getTime()),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `m-overdue-${i}`,
        status: MessageStatus.Queued,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `m-acked-fresh-${i}`,
        status: MessageStatus.Acked,
        expiresAt: new Date(NOW.getTime() + 12 * 3600 * 1000),
        createdAt: new Date(NOW.getTime() - DAY),
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `m-acked-old-${i}`,
        status: MessageStatus.Acked,
        expiresAt: new Date(NOW.getTime() - 3600 * 1000),
        createdAt: new Date(NOW.getTime() - 3 * DAY),
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `m-dead-fresh-${i}`,
        status: MessageStatus.DeadLetter,
        expiresAt: new Date(NOW.getTime() + 13 * DAY),
        createdAt: new Date(NOW.getTime() - DAY),
      })),
      {
        id: 'm-dead-old',
        status: MessageStatus.DeadLetter,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 15 * DAY),
      },
    ];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit();
    const { dataSource, lockQuery } = createDataSource(repo);
    const service = new RetentionService(dataSource, audit as never);

    const res = await service.runOnce(NOW);
    expect(res.markedExpired).toBe(10);
    expect(res.purgedExpired).toBe(1);
    expect(res.purgedAcked).toBe(2);
    expect(res.purgedDeadLetter).toBe(1);
    // No future-expiry row was touched.
    expect(rows.filter((r) => r.id.startsWith('m-future-'))).toHaveLength(100);
    expect(rows.filter((r) => r.id.startsWith('m-acked-fresh-'))).toHaveLength(5);
    expect(rows.filter((r) => r.id.startsWith('m-dead-fresh-'))).toHaveLength(3);

    // The service must not load message rows into memory at all.
    expect(repo.find).not.toHaveBeenCalled();

    // Every expiry-dependent update/delete carries an expiresAt
    // predicate bound to `now`; only the already-expired purge may
    // omit it — it carries the `expired_at` age guard instead (6.4):
    // legacy NULL marks, or marks at least one interval old.
    const expiresAtValue = (criteria: Record<string, unknown>): unknown => {
      const op = criteria.expiresAt as { value?: unknown } | undefined;
      return op?.value;
    };
    for (const [criteria] of repo.update.mock.calls as unknown as [
      Record<string, unknown>,
    ][]) {
      expect(expiresAtValue(criteria)).toEqual(NOW);
    }
    expect(repo.update.mock.calls.length).toBeGreaterThan(0);
    // S1: purge is one raw DELETE per status carrying the expiry
    // predicate and the NOT EXISTS delivery-attempts guard.
    const purgeCalls = (
      lockQuery.mock.calls as unknown as [string, unknown[]][]
    ).filter(([sql]) => String(sql).includes('DELETE FROM messages'));
    expect(purgeCalls).toHaveLength(3);
    for (const [sql, params] of purgeCalls) {
      expect(String(sql)).toContain('delivery_attempts');
      const [status, , expiresBefore, expiredBefore] = params as [
        MessageStatus,
        unknown,
        Date | null,
        Date | null,
      ];
      if (status === MessageStatus.Expired) {
        expect(expiresBefore).toBeNull();
        expect(expiredBefore).toEqual(new Date(NOW.getTime() - DAY));
      } else {
        expect(expiresBefore).toEqual(NOW);
        expect(expiredBefore).toBeNull();
      }
    }
  });

  /**
   * Review V2 6.4: overlapping runs. When another run holds the
   * advisory lock, runOnce must skip safely — no marking, no purging,
   * no audit purge — and report `skipped: true`.
   */
  it('6.4: skips safely when another run holds the execution lock', async () => {
    const rows: Row[] = [
      {
        id: 'm-unacked-old',
        status: MessageStatus.Queued,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
      },
    ];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit();
    const { dataSource, lockQuery } = createDataSource(repo, false);
    const service = new RetentionService(dataSource, audit as never);

    const res = await service.runOnce(NOW);
    expect(res).toEqual({
      markedExpired: 0,
      purgedExpired: 0,
      purgedAcked: 0,
      purgedDeadLetter: 0,
      purgedAudit: 0,
      decisionExpired: 0,
      decisionArtifactsPurged: 0,
      decisionQueueEntriesExpired: 0,
      expiredAssets: 0,
      orphanedAssets: 0,
      skipped: true,
    });
    expect(lockQuery).toHaveBeenCalledWith(
      expect.stringContaining('pg_try_advisory_xact_lock'),
      ['kanso-relay:retention'],
    );
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
    expect(audit.purgeExpired).not.toHaveBeenCalled();
    expect(rows[0].status).toBe(MessageStatus.Queued);
  });

  /**
   * Review V2 6.4: minimum mark age. A row marked `expired` an hour
   * ago survives; a legacy row marked before the `expired_at` column
   * existed (NULL) and a row marked two days ago are purged.
   */
  it('6.4: purge respects the minimum expired-mark age, legacy NULL marks purge', async () => {
    const rows: Row[] = [
      {
        id: 'm-just-marked',
        status: MessageStatus.Expired,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
        expiredAt: new Date(NOW.getTime() - 3600 * 1000),
      },
      {
        id: 'm-legacy-marked',
        status: MessageStatus.Expired,
        expiresAt: new Date(NOW.getTime() - DAY),
        createdAt: new Date(NOW.getTime() - 8 * DAY),
        expiredAt: null,
      },
      {
        id: 'm-old-marked',
        status: MessageStatus.Expired,
        expiresAt: new Date(NOW.getTime() - 2 * DAY),
        createdAt: new Date(NOW.getTime() - 9 * DAY),
        expiredAt: new Date(NOW.getTime() - 2 * DAY),
      },
    ];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit();
    const { dataSource } = createDataSource(repo);
    const service = new RetentionService(dataSource, audit as never);

    const res = await service.runOnce(NOW);
    expect(res.purgedExpired).toBe(2);
    expect(rows.map((r) => r.id)).toEqual(['m-just-marked']);
  });
  it('tenant-scoped run only marks/deletes/counts that tenant', async () => {
    const T = 'tenant-a'; const OTHER = 'tenant-b';
    const row = (id: string, tenantId: string, status: MessageStatus): Row => ({
      id, tenantId, status, expiresAt: new Date(NOW.getTime() - DAY),
      createdAt: new Date(NOW.getTime() - 8 * DAY), expiredAt: null });
    const rows: Row[] = [row('mine-queued', T, MessageStatus.Queued),
      row('theirs-queued', OTHER, MessageStatus.Queued),
      row('mine-acked', T, MessageStatus.Acked), row('theirs-acked', OTHER, MessageStatus.Acked),
      row('mine-dead', T, MessageStatus.DeadLetter), row('theirs-dead', OTHER, MessageStatus.DeadLetter),
      row('mine-expired', T, MessageStatus.Expired), row('theirs-expired', OTHER, MessageStatus.Expired)];
    const { repo } = createMessageRepo(rows);
    const audit = createFakeAudit(); audit.purgeExpired.mockResolvedValue(1);
    const assets = { cleanupExpired: jest.fn(async () => ({ expiredAssets: 1, orphanedAssets: 0 })) };
    const { dataSource } = createDataSource(repo);
    const service = new RetentionService(dataSource, audit as never, assets as never);
    const res = await service.runOnce(NOW, T);
    expect(res).toMatchObject({ markedExpired: 1, purgedExpired: 1, purgedAcked: 1,
      purgedDeadLetter: 1, purgedAudit: 1, expiredAssets: 1, skipped: false });
    expect(rows.map((r) => r.id).sort()).toEqual(
      ['mine-queued', 'theirs-acked', 'theirs-dead', 'theirs-expired', 'theirs-queued']);
    expect(rows.find((r) => r.id === 'theirs-queued')?.status).toBe(MessageStatus.Queued);
    expect(audit.purgeExpired).toHaveBeenCalledWith(NOW, T);
    expect(assets.cleanupExpired).toHaveBeenCalledWith(NOW, T);
  });

  /**
   * Regression: global timer and tenant manual runs must exclude
   * each other in BOTH directions. Previously they used different
   * lock keys (global vs `key:tenantId`), so a tenant manual run
   * could overlap the global run over the same tenant's rows.
   * The first run is held inside its transaction (blocked audit
   * purge) while the second attempts and must skip.
   */
  it.each([
    ['global first blocks tenant manual', undefined, 'tenant-a'],
    ['tenant manual first blocks global', 'tenant-a', undefined],
  ])('lock exclusion: %s', async (_name, firstTenant, secondTenant) => {
    const rows: Row[] = [{
      id: 'm-old', tenantId: 'tenant-a', status: MessageStatus.Queued,
      expiresAt: new Date(NOW.getTime() - DAY),
      createdAt: new Date(NOW.getTime() - 8 * DAY),
    }];
    const { repo } = createMessageRepo(rows);
    const { dataSource } = createLockingDataSource(repo);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const firstAudit = createFakeAudit();
    firstAudit.purgeExpired.mockImplementation(async () => {
      await gate;
      return 0;
    });
    const secondAudit = createFakeAudit();
    const first = new RetentionService(dataSource, firstAudit as never);
    const second = new RetentionService(dataSource, secondAudit as never);

    const firstRun = first.runOnce(NOW, firstTenant);
    // Wait until the first run holds its lock(s) inside the tx.
    for (let i = 0; i < 50 && !firstAudit.purgeExpired.mock.calls.length; i++) {
      await new Promise((r) => setImmediate(r));
    }
    expect(firstAudit.purgeExpired).toHaveBeenCalled();

    const secondRes = await second.runOnce(NOW, secondTenant);
    expect(secondRes.skipped).toBe(true);
    expect(secondRes.markedExpired).toBe(0);
    expect(secondAudit.purgeExpired).not.toHaveBeenCalled();

    release();
    const firstRes = await firstRun;
    expect(firstRes.skipped).toBe(false);
    expect(firstRes.markedExpired).toBe(1);

    // Locks released with the transaction: a later run proceeds.
    const after = await second.runOnce(NOW, secondTenant);
    expect(after.skipped).toBe(false);
  });
});
