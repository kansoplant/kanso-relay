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
 * uses: `id: In([...])`, `status` (plain or `In([...])`) and
 * `expiresAt: LessThanOrEqual(date)`.
 */
function matchesCriteria(
  row: Row,
  criteria: Record<string, unknown>,
): boolean {
  const id = criteria.id as { value?: string[] } | undefined;
  if (id && Array.isArray(id.value) && !id.value.includes(row.id)) {
    return false;
  }
  const wanted = statusFilter(criteria as { status?: unknown });
  if (wanted && !wanted.includes(row.status)) return false;
  const expiresAt = criteria.expiresAt as { value?: Date } | undefined;
  if (expiresAt?.value instanceof Date && row.expiresAt > expiresAt.value) {
    return false;
  }
  return true;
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
      criteria: Record<string, unknown>,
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
  const del = jest.fn(async (criteria: Record<string, unknown>) => {
    let affected = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (matchesCriteria(rows[i], criteria)) {
        rows.splice(i, 1);
        affected++;
      }
    }
    return { affected };
  });
  return { rows, repo: { find, update, delete: del } };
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
    const dataSource = { getRepository: jest.fn(() => repo) };
    const service = new RetentionService(
      dataSource as never,
      audit as never,
    );

    const first = await service.runOnce(NOW);
    expect(first.markedExpired).toBe(1);
    expect(first.purgedExpired).toBe(0);
    expect(rows.find((r) => r.id === 'm-unacked-old')?.status).toBe('expired');
    expect(rows).toHaveLength(2); // expired state exists before purge

    const second = await service.runOnce(NOW);
    expect(second.markedExpired).toBe(0);
    expect(second.purgedExpired).toBe(1);
    expect(rows.find((r) => r.id === 'm-unacked-old')).toBeUndefined();
    expect(audit.purgeExpired).toHaveBeenCalledWith(NOW);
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
    const dataSource = { getRepository: jest.fn(() => repo) };
    const service = new RetentionService(dataSource as never, audit as never);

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
   * that depends on expiry. The step-1 purge is the exception: rows
   * already `expired` are by definition due, so it deletes by status
   * alone with no expiry predicate.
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
    const dataSource = { getRepository: jest.fn(() => repo) };
    const service = new RetentionService(dataSource as never, audit as never);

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
    // predicate bound to `now`; only the already-expired purge
    // (status-only) may omit it.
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
    for (const [criteria] of repo.delete.mock.calls as unknown as [
      Record<string, unknown>,
    ][]) {
      if (criteria.status === MessageStatus.Expired) {
        expect(criteria.expiresAt).toBeUndefined();
      } else {
        expect(expiresAtValue(criteria)).toEqual(NOW);
      }
    }
    expect(repo.delete.mock.calls.length).toBeGreaterThan(0);
  });
});
