/**
 * Migration shape (simulated query runner): expand-only principal
 * columns, CHECK/FK tenant pins, human idempotency + DM pair unique
 * indexes, nullable shared-retention expiry, and a down() that
 * refuses once human-principal data exists.
 */
import { HumanChatPrincipal20261227160000 } from './20261227160000-HumanChatPrincipal';

async function capture(direction: 'up' | 'down'): Promise<string[]> {
  const statements: string[] = [];
  const migration = new HumanChatPrincipal20261227160000();
  await migration[direction]({
    query: async (sql: string) => { statements.push(sql); },
  } as never);
  return statements;
}

describe('HumanChatPrincipal migration', () => {
  it('up adds principal columns beside legacy agent columns', async () => {
    const sql = (await capture('up')).join('\n');
    for (const fragment of [
      'sender_principal_kind', 'sender_human_user_id',
      'owner_principal_kind', 'owner_human_user_id',
      'principal_kind', 'human_user_id',
      'created_by_principal_kind', 'dm_principal_a_key',
      'CHK_messages_sender_principal', 'CHK_assets_owner_principal',
      'CHK_thread_members_principal', 'CHK_threads_creator_principal',
      'FK_messages_sender_human_tenant', 'FK_assets_owner_human_tenant',
      'FK_thread_members_human_tenant',
      'UQ_messages_human_idempotency', 'UQ_threads_dm_principal_pair',
      'UQ_thread_members_thread_human',
      'ALTER COLUMN "sender_agent_id" DROP NOT NULL',
      'ALTER COLUMN "owner_agent_id" DROP NOT NULL',
      'ALTER COLUMN "agent_id" DROP NOT NULL',
      'ALTER COLUMN "expires_at" DROP NOT NULL',
    ]) {
      expect(sql).toContain(fragment);
    }
  });

  it('down refuses when human data exists, else reverses', async () => {
    const statements = await capture('down');
    expect(statements[0]).toContain('RAISE EXCEPTION');
    expect(statements[0]).toContain('human-principal data exists');
    const sql = statements.join('\n');
    expect(sql).toContain('DROP COLUMN IF EXISTS "sender_principal_kind"');
    expect(sql).toContain('ALTER COLUMN "expires_at" SET NOT NULL');
    expect(sql).toContain('CHK_threads_dm_pair_present');
  });
});
