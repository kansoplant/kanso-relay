/**
 * Agent title migration (Owner 2026-12-25) against real
 * PostgreSQL: `agents.title` is added and existing
 * "Name — Title" display names are backfilled, while rows
 * that do not match that exact shape stay untouched.
 * Simulated rows only; scratch database via test-db.ts.
 */
import './test-env';
import type { DataSource } from 'typeorm';
import { AgentTitle20261225160000 } from '../src/database/migrations/20261225160000-AgentTitle';
import { dropTestDb, resetTestDb } from './test-db';

const TENANT = '00000000-0000-4000-8000-000000000001';

const ROWS: Array<[string, string | null]> = [
  ['muse-peter', 'Peter — Content Marketing Specialist'],
  ['muse-hanah', 'Hanah – Chief Agent'],
  ['muse-multi', 'A — B — C'],
  ['muse-hyphen', 'Mary-Jane'],
  ['muse-nospace', 'Peter—Content'],
  ['muse-trailing', 'Peter —'],
  ['muse-leading', '— Content'],
  ['muse-solo', 'Solo'],
  ['muse-null', null],
];

describe('AgentTitle migration backfill', () => {
  let ds: DataSource;
  const migration = new AgentTitle20261225160000();

  async function run(direction: 'up' | 'down'): Promise<void> {
    const runner = ds.createQueryRunner();
    try {
      await migration[direction](runner);
    } finally {
      await runner.release();
    }
  }

  async function readAll(): Promise<Map<string, {
    display_name: string | null; title?: string | null;
  }>> {
    const rows = await ds.query(
      'SELECT handle, display_name, title FROM agents ORDER BY handle',
    ) as Array<{ handle: string; display_name: string | null; title: string | null }>;
    return new Map(rows.map((r) => [r.handle, r]));
  }

  beforeAll(async () => {
    ds = await resetTestDb();
    // Back to the pre-title schema, seed legacy rows, re-apply.
    await run('down');
    for (const [handle, displayName] of ROWS) {
      await ds.query(
        `INSERT INTO agents (tenant_id, handle, display_name)
         VALUES ($1, $2, $3)`,
        [TENANT, handle, displayName],
      );
    }
    await run('up');
  }, 120000);

  afterAll(async () => {
    await ds.destroy();
    await dropTestDb();
  });

  it('splits only the exact "Name — Title" shape', async () => {
    const byHandle = await readAll();
    expect(byHandle.get('muse-peter')).toMatchObject({
      display_name: 'Peter', title: 'Content Marketing Specialist',
    });
    expect(byHandle.get('muse-hanah')).toMatchObject({
      display_name: 'Hanah', title: 'Chief Agent',
    });
    // First separator wins; the title may contain more dashes.
    expect(byHandle.get('muse-multi')).toMatchObject({
      display_name: 'A', title: 'B — C',
    });
  });

  it('leaves non-matching rows byte-for-byte untouched', async () => {
    const byHandle = await readAll();
    for (const [handle, displayName] of ROWS.slice(3)) {
      expect(byHandle.get(handle)).toMatchObject({
        display_name: displayName, title: null,
      });
    }
  });

  it('down rejoins name and title; up re-splits them', async () => {
    await run('down');
    const rows = await ds.query(
      `SELECT display_name FROM agents WHERE handle = 'muse-peter'`,
    ) as Array<{ display_name: string }>;
    expect(rows[0].display_name)
      .toBe('Peter — Content Marketing Specialist');
    await run('up');
    const byHandle = await readAll();
    expect(byHandle.get('muse-peter')).toMatchObject({
      display_name: 'Peter', title: 'Content Marketing Specialist',
    });
    expect(byHandle.get('muse-hyphen')).toMatchObject({
      display_name: 'Mary-Jane', title: null,
    });
  });

  it('down refuses before any change when a pair exceeds 128', async () => {
    // Boundary: 100 + 3 + 25 = 128 fits; 100 + 3 + 26 = 129 does not.
    const exactName = 'N'.repeat(100);
    const exactTitle = 'T'.repeat(25);
    const overName = 'O'.repeat(100);
    const overTitle = 'X'.repeat(26);
    await ds.query(
      `INSERT INTO agents (tenant_id, handle, display_name, title)
       VALUES ($1, 'muse-exact128', $2, $3),
              ($1, 'muse-over129', $4, $5)`,
      [TENANT, exactName, exactTitle, overName, overTitle],
    );

    await expect(run('down'))
      .rejects.toThrow(/cannot revert AgentTitle/);

    // Nothing moved: the fittable rows were not rejoined either,
    // and the title column (read by readAll) was not dropped.
    const byHandle = await readAll();
    expect(byHandle.get('muse-peter')).toMatchObject({
      display_name: 'Peter', title: 'Content Marketing Specialist',
    });
    expect(byHandle.get('muse-exact128')).toMatchObject({
      display_name: exactName, title: exactTitle,
    });
    expect(byHandle.get('muse-over129')).toMatchObject({
      display_name: overName, title: overTitle,
    });

    // Shorten the offending title to the exact boundary: down now
    // succeeds and both rejoined names are exactly 128 chars.
    await ds.query(
      `UPDATE agents SET title = $1 WHERE handle = 'muse-over129'`,
      ['X'.repeat(25)],
    );
    await run('down');
    const rows = await ds.query(
      `SELECT handle, display_name FROM agents
        WHERE handle IN ('muse-exact128', 'muse-over129')
        ORDER BY handle`,
    ) as Array<{ handle: string; display_name: string }>;
    expect(rows).toEqual([
      { handle: 'muse-exact128',
        display_name: `${exactName} — ${exactTitle}` },
      { handle: 'muse-over129',
        display_name: `${overName} — ${'X'.repeat(25)}` },
    ]);
    for (const row of rows) expect(row.display_name).toHaveLength(128);
    await run('up');
  });
});
