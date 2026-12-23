/**
 * E2E (Settings S2, PostgreSQL): Owner-only agent/token
 * administration against the real store — audit rows in the
 * database, hash-only token storage, concurrent rotate
 * single-winner under row locks, audit-failure rollback via a
 * failing audit trigger, cross-tenant 404. Simulated data only;
 * run --runInBand (shared scratch database).
 */
import {
  setupMemberAdminPg, ORG_B, type MemberAdminPgContext,
} from './identity-member-admin-pg-harness';

describe('settings agents (postgres)', () => {
  let ctx: MemberAdminPgContext;
  const base = '/identity/settings';
  let agentId: string;
  let tokenId: string;

  beforeAll(async () => {
    ctx = await setupMemberAdminPg();
  }, 120_000);

  afterAll(async () => { await ctx.close(); });

  it('owner creates/issues; DB holds hash only + settings audit', async () => {
    const created = await ctx.req('POST', `${base}/agents`, {
      cookie: ctx.ownerCookie,
      body: { handle: 'muse-pg-settings', displayName: 'PG Settings' },
    });
    expect(created.status).toBe(201);
    agentId = created.body.id as unknown as string;
    const issued = await ctx.req('POST', `${base}/agents/${agentId}/tokens`, {
      cookie: ctx.ownerCookie, body: {},
    });
    expect(issued.status).toBe(201);
    tokenId = issued.body.tokenId as unknown as string;
    const plaintext = issued.body.token as unknown as string;
    expect(plaintext).toMatch(/^kr_[0-9a-f]{64}$/);
    const rows = await ctx.ds.query(
      'SELECT token_hash, token_prefix, scope FROM agent_tokens WHERE id = $1',
      [tokenId]);
    expect(rows[0].token_hash).not.toBe(plaintext);
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].scope).toBe('messaging');
    const audits = await ctx.ds.query(
      `SELECT action, actor, metadata FROM audit_logs
        WHERE metadata->>'via' = 'settings' ORDER BY created_at, id`);
    expect(audits.map((a: { action: string }) => a.action))
      .toEqual(['agent.create', 'token.issue']);
    expect(audits[0].actor).toBe(`human:${ctx.ownerId}`);
    expect(JSON.stringify(audits)).not.toContain(plaintext);
  });

  it('admin is denied suspend/issue directly against the API', async () => {
    for (const [method, path] of [
      ['POST', `${base}/agents/${agentId}/suspend`],
      ['POST', `${base}/agents/${agentId}/tokens`],
      ['GET', `${base}/agents`],
    ] as const) {
      const res = await ctx.req(method, path, {
        cookie: ctx.adminCookie, body: method === 'POST' ? {} : undefined,
      });
      expect(res.status).toBe(403);
      expect(ctx.code(res)).toBe('settings_agents_forbidden');
    }
  });

  it('concurrent rotate: exactly one wins under row locks', async () => {
    const second = await ctx.secondSession(
      'owner@example.test', 'OwnerPass123!');
    const legs = [
      await ctx.prepare('POST', `${base}/tokens/${tokenId}/rotate`,
        { cookie: ctx.ownerCookie }),
      await ctx.prepare('POST', `${base}/tokens/${tokenId}/rotate`,
        { cookie: second }),
    ];
    const [a, b] = await ctx.barrier(legs);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const active = await ctx.ds.query(
      `SELECT id FROM agent_tokens
        WHERE agent_id = $1 AND revoked_at IS NULL`, [agentId]);
    expect(active).toHaveLength(1);
    const rotateAudits = await ctx.ds.query(
      `SELECT id FROM audit_logs WHERE action = 'token.rotate'
        AND metadata->>'via' = 'settings'`);
    expect(rotateAudits).toHaveLength(1);
    tokenId = active[0].id as string;
  });

  it('audit failure rolls the mutation back (failing trigger)', async () => {
    await ctx.ds.query(`
      CREATE OR REPLACE FUNCTION fail_settings_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'agent.create' THEN
          RAISE EXCEPTION 'simulated audit failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_settings_audit_trigger
        BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION fail_settings_audit();
    `);
    try {
      const res = await ctx.req('POST', `${base}/agents`, {
        cookie: ctx.ownerCookie, body: { handle: 'muse-rollback' },
      });
      expect(res.status).toBe(500);
      const rows = await ctx.ds.query(
        'SELECT id FROM agents WHERE handle = $1', ['muse-rollback']);
      expect(rows).toHaveLength(0);
    } finally {
      await ctx.ds.query(`
        DROP TRIGGER IF EXISTS fail_settings_audit_trigger ON audit_logs;
        DROP FUNCTION IF EXISTS fail_settings_audit();
      `);
    }
    const ok = await ctx.req('POST', `${base}/agents`, {
      cookie: ctx.ownerCookie, body: { handle: 'muse-rollback' },
    });
    expect(ok.status).toBe(201);
  });

  it('cross-tenant agent is 404; revoke is idempotent', async () => {
    const [foreign] = await ctx.ds.query(
      `INSERT INTO agents (handle, display_name, tenant_id)
       VALUES ('muse-pg-foreign', 'Foreign', $1) RETURNING id`, [ORG_B]);
    const res = await ctx.req('GET', `${base}/agents/${foreign.id}`, {
      cookie: ctx.ownerCookie,
    });
    expect(res.status).toBe(404);
    const first = await ctx.req('POST', `${base}/tokens/${tokenId}/revoke`, {
      cookie: ctx.ownerCookie, body: {},
    });
    expect(first.status).toBe(200);
    const second = await ctx.req('POST', `${base}/tokens/${tokenId}/revoke`, {
      cookie: ctx.ownerCookie, body: {},
    });
    expect(second.status).toBe(200);
    const revokeAudits = await ctx.ds.query(
      `SELECT id FROM audit_logs WHERE action = 'token.revoke'
        AND metadata->>'via' = 'settings'`);
    expect(revokeAudits).toHaveLength(1);
  });

  it('admin token rotate is 403; no token/audit/mutation, revoke ok', async () => {
    const [agent] = await ctx.ds.query(
      'SELECT tenant_id FROM agents WHERE id = $1', [agentId]);
    const [adminToken] = await ctx.ds.query(
      `INSERT INTO agent_tokens
         (tenant_id, agent_id, token_hash, token_prefix, scope)
       VALUES ($1, $2, repeat('b', 64), 'kr_adminseed', 'admin')
       RETURNING id`, [agent.tenant_id, agentId]);
    const countTokens = async () => (await ctx.ds.query(
      'SELECT id FROM agent_tokens WHERE agent_id = $1', [agentId])).length;
    const before = await countTokens();
    const res = await ctx.req(
      'POST', `${base}/tokens/${adminToken.id}/rotate`,
      { cookie: ctx.ownerCookie, body: {} });
    expect(res.status).toBe(403);
    expect(ctx.code(res)).toBe('settings_admin_token_rotate_forbidden');
    expect(res.body.token).toBeUndefined();
    expect(await countTokens()).toBe(before);
    const [row] = await ctx.ds.query(
      `SELECT revoked_at, rotated_at FROM agent_tokens WHERE id = $1`,
      [adminToken.id]);
    expect(row.revoked_at).toBeNull();
    expect(row.rotated_at).toBeNull();
    const rotateAudits = await ctx.ds.query(
      `SELECT id FROM audit_logs WHERE action = 'token.rotate'
        AND metadata->>'via' = 'settings'`);
    expect(rotateAudits).toHaveLength(1); // only the messaging rotate
    const revoked = await ctx.req(
      'POST', `${base}/tokens/${adminToken.id}/revoke`,
      { cookie: ctx.ownerCookie, body: {} });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({
      scope: 'admin', status: 'revoked',
    });
  });
});
