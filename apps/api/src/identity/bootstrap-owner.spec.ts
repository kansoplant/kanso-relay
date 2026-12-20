/** One-time Owner bootstrap: self-disable, no promotion, atomic. */
import {
  bootstrapOwner, BootstrapRefusedError, type BootstrapDb,
} from './bootstrap-owner';

function fakeDb(state: { owner?: boolean; user?: boolean; org?: boolean }) {
  const calls: string[] = [];
  const db: BootstrapDb = {
    query: async (sql: string) => {
      calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      if (sql.includes('FROM "organizations"')) {
        return { rows: state.org === false ? [] : [{ id: 'org' }] };
      }
      if (sql.includes('"role" = \'owner\'')) {
        return { rows: state.owner ? [{ id: 'm' }] : [] };
      }
      if (sql.includes('FROM "user"')) {
        return { rows: state.user ? [{ id: 'u' }] : [] };
      }
      return { rows: [] };
    },
  };
  return { db, calls };
}

const input = {
  email: 'Owner@Example.test',
  displayName: 'Owner',
  passwordHash: 'hash-only',
};

describe('bootstrapOwner', () => {
  it('creates user+account+membership+audit in one transaction', async () => {
    const { db, calls } = fakeDb({});
    const result = await bootstrapOwner(db, input);
    expect(result.userId).toBeTruthy();
    expect(calls[0]).toBe('BEGIN');
    expect(calls[calls.length - 1]).toBe('COMMIT');
    expect(calls.join(' ')).toContain('INSERT INTO "audit_logs"');
    expect(calls.join(' ')).not.toContain('ROLLBACK');
  });

  it('self-disables once an Owner exists', async () => {
    const { db, calls } = fakeDb({ owner: true });
    await expect(bootstrapOwner(db, input))
      .rejects.toBeInstanceOf(BootstrapRefusedError);
    expect(calls).toContain('ROLLBACK');
    expect(calls.join(' ')).not.toContain('INSERT INTO "user"');
  });

  it('refuses to promote an existing account', async () => {
    const { db } = fakeDb({ user: true });
    await expect(bootstrapOwner(db, input)).rejects.toThrow(/already/);
  });

  it('refuses before migrations (no organization)', async () => {
    const { db } = fakeDb({ org: false });
    await expect(bootstrapOwner(db, input)).rejects.toThrow(/migrations/);
  });
});
