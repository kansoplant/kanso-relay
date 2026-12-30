/**
 * Transactional in-memory fake for decision-card tests. Models
 * snapshot/rollback, serialised transactions (card row lock),
 * conditional UPDATEs (TypeORM `[rows, count]` shape), unique PKs
 * and a fake DB clock. Only the query shapes decision/messaging/
 * retention code uses; unknown raw SQL throws.
 */
import { randomUUID } from 'node:crypto';
import { expireFakeDecisionQueueEntries } from './decision-fake-queue';

type Row = Record<string, unknown>;
type Table = Map<string, Row>;

export interface DecisionFake {
  dataSource: never;
  tables: Map<unknown, Table>;
  rows: (entity: unknown) => Row[];
  insert: (entity: unknown, row: Row) => Row;
  /** Mutable database clock returned by clock_timestamp(). */
  clock: { now: Date };
  /** One-shot failure injection by step name. */
  failOnce: Set<string>;
  auditRows: Row[];
  audit: {
    record: jest.Mock;
    log: jest.Mock;
    purgeExpired: jest.Mock;
  };
}

function clone<T>(value: T): T {
  if (value instanceof Date) return new Date(value) as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  if (Array.isArray(value)) return value.map(clone) as T;
  if (value && typeof value === 'object') {
    const out: Row = {};
    for (const [k, v] of Object.entries(value as Row)) out[k] = clone(v);
    return out as T;
  }
  return value;
}

function pkOf(entity: unknown, row: Row): string {
  const name = (entity as { name?: string })?.name ?? '';
  if (name === 'DecisionCard' || name === 'DecisionTombstone') {
    return String(row.decisionId);
  }
  return String(row.id);
}

function matches(row: Row, where: unknown): boolean {
  if (Array.isArray(where)) return where.some((w) => matches(row, w));
  if (!where || typeof where !== 'object') return true;
  for (const [key, expected] of Object.entries(where as Row)) {
    const actual = row[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      const op = expected as { type?: string; value?: unknown };
      if (op.type === 'in') {
        if (!(op.value as unknown[]).includes(actual)) return false;
        continue;
      }
      if (op.type === 'isNull') {
        if (actual != null) return false;
        continue;
      }
      if (op.type === 'moreThan') {
        if (!(actual instanceof Date) || actual <= (op.value as Date)) {
          return false;
        }
        continue;
      }
      if (op.type === 'lessThanOrEqual') {
        if (!(actual instanceof Date) || actual > (op.value as Date)) {
          return false;
        }
        continue;
      }
    }
    if (actual instanceof Date && expected instanceof Date) {
      if (actual.getTime() !== expected.getTime()) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function cardToSnake(row: Row): Row {
  return {
    decision_id: row.decisionId,
    tenant_id: row.tenantId,
    thread_id: row.threadId,
    request_message_id: row.requestMessageId,
    response_message_id: row.responseMessageId ?? null,
    requester_kind: row.requesterKind,
    requester_id: row.requesterId,
    status: row.status,
    created_at: row.createdAt,
    expires_at: row.expiresAt,
    terminal_at: row.terminalAt ?? null,
    resolved_by_kind: row.resolvedByKind ?? null,
    resolved_by_id: row.resolvedById ?? null,
    artifact_guarantee_until: row.artifactGuaranteeUntil,
  };
}

export function createDecisionFake(
  entities: Record<string, unknown>,
  start: Date,
): DecisionFake {
  const tables = new Map<unknown, Table>();
  const tableFor = (entity: unknown): Table => {
    let table = tables.get(entity);
    if (!table) tables.set(entity, (table = new Map()));
    return table;
  };
  const clock = { now: start };
  const failOnce = new Set<string>();
  const maybeFail = (step: string): void => {
    if (failOnce.delete(step)) throw new Error(`injected failure: ${step}`);
  };
  const auditRows: Row[] = [];

  const repoFor = (entity: unknown) => {
    const name = (entity as { name?: string })?.name ?? '';
    const find = async (opts: { where?: unknown } = {}): Promise<Row[]> =>
      [...tableFor(entity).values()]
        .filter((row) => matches(row, opts.where))
        .map(clone);
    return {
      find: jest.fn(find),
      findOne: jest.fn(async (opts: { where?: unknown } = {}) => {
        const rows = await find(opts);
        return rows[0] ?? null;
      }),
      findAndCount: jest.fn(
        async (opts: { where?: unknown; skip?: number; take?: number } = {}) => {
          const rows = await find(opts);
          const page = rows.slice(
            opts.skip ?? 0,
            (opts.skip ?? 0) + (opts.take ?? rows.length),
          );
          return [page, rows.length];
        },
      ),
      count: jest.fn(async (opts: { where?: unknown } = {}) =>
        (await find(opts)).length,
      ),
      create: jest.fn((row: Row) => row),
      save: jest.fn(async (value: Row | Row[]) => {
        const saveOne = (row: Row): Row => {
          if (name === 'QueueEntry') maybeFail('queue');
          if (name === 'Message') maybeFail('message');
          if (name === 'DecisionIdempotency') maybeFail('idempotency');
          if (!row.id && name !== 'DecisionCard' && name !== 'DecisionTombstone') {
            row.id = randomUUID();
          }
          const pk = pkOf(entity, row);
          const table = tableFor(entity);
          const existing = table.get(pk);
          if (existing && existing !== row) {
            // Upsert-by-PK for the same logical row (message status
            // updates); a different decision card id is a conflict.
            if (name === 'DecisionCard') {
              const err = new Error('duplicate decision') as Error & {
                code: string;
                constraint: string;
              };
              err.code = '23505';
              err.constraint = 'PK_decision_cards';
              throw err;
            }
          }
          table.set(pk, clone(row));
          return row;
        };
        return Array.isArray(value) ? value.map(saveOne) : saveOne(value);
      }),
      update: jest.fn(async (criteria: unknown, patch: Row) => {
        let affected = 0;
        for (const row of tableFor(entity).values()) {
          if (matches(row, criteria)) {
            Object.assign(row, clone(patch));
            affected += 1;
          }
        }
        return { affected };
      }),
      delete: jest.fn(async (criteria: unknown) => {
        let affected = 0;
        for (const [pk, row] of [...tableFor(entity).entries()]) {
          if (matches(row, criteria)) {
            tableFor(entity).delete(pk);
            affected += 1;
          }
        }
        return { affected };
      }),
      createQueryBuilder: jest.fn(() => {
        throw new Error('query builder not modelled in decision fake');
      }),
    };
  };

  const cardTable = () => tableFor(entities.DecisionCard);
  const query = async (sql: string, params: unknown[] = []): Promise<unknown> => {
    const text = sql.replace(/\s+/g, ' ');
    if (text.includes('clock_timestamp() AS now')) return [{ now: clock.now }];
    if (text.includes('pg_try_advisory_xact_lock')) return [{ locked: true }];
    if (/pg_advisory_xact_lock|mailbox_fences/.test(text)) return []; // ADR-0044 unfenced
    if (text.includes('SELECT * FROM decision_cards WHERE decision_id')) {
      const row = cardTable().get(String(params[0]));
      return row ? [cardToSnake(clone(row))] : [];
    }
    if (text.includes('SELECT decision_id FROM decision_cards')) {
      return [...cardTable().values()]
        .filter(
          (r) =>
            r.requestMessageId === params[0] ||
            r.responseMessageId === params[0],
        )
        .map((r) => ({ decision_id: r.decisionId }));
    }
    if (text.startsWith('UPDATE decision_cards')) {
      maybeFail('claim');
      const out: Row[] = [];
      for (const row of cardTable().values()) {
        if (text.includes("SET status = 'expired'") && text.includes('expires_at <=')) {
          // Retention expiry sweep.
          const now = params[0] as Date;
          const tenantId = params[1] as string | null;
          if (
            row.status === 'pending' &&
            (row.expiresAt as Date) <= now &&
            (!tenantId || row.tenantId === tenantId)
          ) {
            row.status = 'expired';
            row.terminalAt = row.expiresAt;
            out.push({
              decision_id: row.decisionId,
              thread_id: row.threadId,
              created_at: row.createdAt,
              expires_at: row.expiresAt,
            });
          }
          continue;
        }
        if (row.decisionId !== params[0] || row.status !== 'pending') continue;
        if (text.includes("SET status = 'expired'")) {
          row.status = 'expired';
          row.terminalAt = row.expiresAt;
          out.push({ decision_id: row.decisionId });
        } else if ((row.expiresAt as Date) > clock.now) {
          if (text.includes("SET status = 'resolved'")) {
            row.status = 'resolved';
            row.terminalAt = params[1];
            row.responseMessageId = params[2];
            row.resolvedByKind = params[3];
            row.resolvedById = params[4];
          } else {
            row.status = 'cancelled';
            row.terminalAt = params[1];
          }
          out.push({ decision_id: row.decisionId });
        }
      }
      // TypeORM UPDATE ... RETURNING yields [rows, count].
      return [out, out.length];
    }
    if (text.startsWith('INSERT INTO decision_tombstones')) {
      maybeFail('tombstone');
      const table = tableFor(entities.DecisionTombstone);
      const id = String(params[0]);
      if (!table.has(id)) {
        // Retention expiry uses VALUES ($1, $2, 'expired', $3, $4, $4);
        // resolve/cancel/purge pass all six values as parameters.
        const literalExpired = text.includes("'expired'");
        table.set(id, {
          decisionId: id,
          threadId: params[1],
          status: literalExpired ? 'expired' : params[2],
          createdAt: literalExpired ? params[2] : params[3],
          expiresAt: literalExpired ? params[3] : params[4],
          terminalAt: literalExpired ? params[3] : params[5],
        });
      }
      return [];
    }
    if (text.includes('FROM decision_cards') && text.includes('artifact_guarantee_until <')) {
      const now = params[0] as Date;
      const tenantId = params[1] as string | null;
      return [...cardTable().values()]
        .filter(
          (r) =>
            r.status !== 'pending' &&
            (r.artifactGuaranteeUntil as Date) < now &&
            (!tenantId || r.tenantId === tenantId),
        )
        .slice(0, 500)
        .map((r) => ({
          decision_id: r.decisionId,
          thread_id: r.threadId,
          status: r.status,
          created_at: r.createdAt,
          expires_at: r.expiresAt,
          terminal_at: r.terminalAt,
          request_message_id: r.requestMessageId,
          response_message_id: r.responseMessageId ?? null,
        }));
    }
    if (text.startsWith('DELETE FROM decision_idempotency')) {
      for (const [pk, row] of [...tableFor(entities.DecisionIdempotency)]) {
        if (row.decisionId === params[0]) {
          tableFor(entities.DecisionIdempotency).delete(pk);
        }
      }
      return [];
    }
    if (text.startsWith('DELETE FROM decision_cards')) {
      cardTable().delete(String(params[0]));
      return [];
    }
    if (text.startsWith('DELETE FROM queue_entries')) {
      return expireFakeDecisionQueueEntries(tables, entities, params);
    }
    if (text.startsWith('DELETE FROM messages')) {
      const ids = params[0] as string[];
      for (const id of ids) tableFor(entities.Message).delete(id);
      for (const [pk, row] of [...tableFor(entities.QueueEntry)]) {
        if (ids.includes(row.messageId as string)) {
          tableFor(entities.QueueEntry).delete(pk);
        }
      }
      return [];
    }
    throw new Error(`unmodelled SQL in decision fake: ${text.slice(0, 120)}`);
  };

  const manager = {
    getRepository: jest.fn(repoFor),
    query: jest.fn(query),
  };
  let chain: Promise<unknown> = Promise.resolve();
  const transaction = jest.fn(
    (cb: (m: unknown) => Promise<unknown>): Promise<unknown> => {
      const run = async (): Promise<unknown> => {
        const snapshot = new Map<unknown, Table>();
        for (const [entity, table] of tables) {
          snapshot.set(
            entity,
            new Map([...table].map(([k, v]) => [k, clone(v)])),
          );
        }
        const auditSnapshot = clone(auditRows);
        try {
          return await cb(manager);
        } catch (err) {
          tables.clear();
          for (const [entity, table] of snapshot) tables.set(entity, table);
          auditRows.length = 0;
          auditRows.push(...auditSnapshot);
          throw err;
        }
      };
      const result = chain.then(run, run);
      chain = result.catch(() => undefined);
      return result;
    },
  );
  const dataSource = {
    getRepository: jest.fn(repoFor),
    transaction,
    query: jest.fn(query),
  };
  const audit = {
    record: jest.fn(async (input: Row) => {
      maybeFail('audit');
      const row = { id: randomUUID(), ...clone(input) };
      auditRows.push(row);
      return row;
    }),
    log: jest.fn(async (input: Row) => {
      auditRows.push({ id: randomUUID(), ...clone(input) });
    }),
    purgeExpired: jest.fn(async () => 0),
  };
  return {
    dataSource: dataSource as never,
    tables,
    rows: (entity) => [...tableFor(entity).values()].map(clone),
    insert: (entity, row) => {
      tableFor(entity).set(pkOf(entity, row), clone(row));
      return row;
    },
    clock,
    failOnce,
    auditRows,
    audit,
  };
}
