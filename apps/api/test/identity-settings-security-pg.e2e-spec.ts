/**
 * E2E (Settings S3a/S3b, PostgreSQL): Owner-only allowlist and
 * Owner+Admin audit read against the real store — audit rows in
 * the database, default-open transitions, audit-failure rollback
 * via a failing audit trigger, cross-tenant 404, stable audit
 * pagination tie-breaker. Simulated data only; run --runInBand
 * (shared scratch database).
 */
import {
  setupMemberAdminPg, ORG_B, type MemberAdminPgContext,
} from './identity-member-admin-pg-harness';

describe('settings security (postgres)', () => {
  let ctx: MemberAdminPgContext;
  const base = '/identity/settings';
  let senderId: string;
  let recipientId: string;

  beforeAll(async () => {
    ctx = await setupMemberAdminPg();
    for (const handle of ['muse-pg-sender', 'muse-pg-recipient']) {
      const created = await ctx.req('POST', `${base}/agents`, {
        cookie: ctx.ownerCookie, body: { handle },
      });
      expect(created.status).toBe(201);
      if (handle.endsWith('sender')) {
        senderId = created.body.id as unknown as string;
      } else {
        recipientId = created.body.id as unknown as string;
      }
    }
  }, 120_000);

  afterAll(async () => { await ctx.close(); });

  it('owner adds/removes; DB + settings audit agree, 1→0 widens', async () => {
    const added = await ctx.req('POST', `${base}/allowlist`, {
      cookie: ctx.ownerCookie,
      body: { senderAgentId: senderId, recipientAgentId: recipientId },
    });
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({
      senderHandle: 'muse-pg-sender', senderEntryCount: 1,
      isLastForSender: true,
    });
    const rows = await ctx.ds.query(
      `SELECT tenant_id, created_by_agent_id FROM allowlist_entries
        WHERE sender_agent_id = $1`, [senderId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].created_by_agent_id).toBeNull();
    const audits = await ctx.ds.query(
      `SELECT actor, metadata FROM audit_logs
        WHERE action = 'allowlist.add' AND metadata->>'via' = 'settings'`);
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe(`human:${ctx.ownerId}`);

    const auditList = await ctx.req(
      'GET', `${base}/audit-logs?action=allowlist.add`,
      { cookie: ctx.adminCookie });
    expect(auditList.status).toBe(200);
    expect(auditList.body.total).toBe(1);
    const row = (auditList.body.data as unknown as
      Array<Record<string, unknown>>)[0];
    expect(row).not.toHaveProperty('metadata');

    const removed = await ctx.req(
      'DELETE', `${base}/allowlist/${senderId}/${recipientId}`,
      { cookie: ctx.ownerCookie });
    expect(removed.body).toMatchObject({
      removed: true, senderEntryCount: 0,
    });
    const after = await ctx.ds.query(
      'SELECT id FROM allowlist_entries WHERE sender_agent_id = $1',
      [senderId]);
    expect(after).toHaveLength(0);
  });

  it('admin denied allowlist + security, allowed audit read', async () => {
    for (const [method, path, body] of [
      ['GET', `${base}/allowlist`, undefined],
      ['POST', `${base}/allowlist`,
        { senderAgentId: senderId, recipientAgentId: recipientId }],
      ['DELETE', `${base}/allowlist/${senderId}/${recipientId}`, undefined],
    ] as const) {
      const res = await ctx.req(method, path, {
        cookie: ctx.adminCookie, body,
      });
      expect(res.status).toBe(403);
      expect(ctx.code(res)).toBe('settings_allowlist_forbidden');
    }
    const security = await ctx.req('GET', `${base}/system-security`, {
      cookie: ctx.adminCookie,
    });
    expect(security.status).toBe(403);
    expect(ctx.code(security)).toBe('settings_security_forbidden');
    expect((await ctx.req('GET', `${base}/audit-logs`, {
      cookie: ctx.adminCookie,
    })).status).toBe(200);
    const ownerSecurity = await ctx.req(
      'GET', `${base}/system-security`, { cookie: ctx.ownerCookie });
    expect(ownerSecurity.status).toBe(200);
    expect(ownerSecurity.body).toMatchObject({
      viewerFallback: { readOnly: true },
    });
  });

  it('audit failure rolls allowlist add back (failing trigger)', async () => {
    await ctx.ds.query(`
      CREATE OR REPLACE FUNCTION fail_allowlist_audit() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'allowlist.add' THEN
          RAISE EXCEPTION 'simulated audit failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fail_allowlist_audit_trigger
        BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION fail_allowlist_audit();
    `);
    try {
      const res = await ctx.req('POST', `${base}/allowlist`, {
        cookie: ctx.ownerCookie,
        body: { senderAgentId: senderId, recipientAgentId: recipientId },
      });
      expect(res.status).toBe(500);
      const rows = await ctx.ds.query(
        'SELECT id FROM allowlist_entries WHERE sender_agent_id = $1',
        [senderId]);
      expect(rows).toHaveLength(0);
    } finally {
      await ctx.ds.query(`
        DROP TRIGGER IF EXISTS fail_allowlist_audit_trigger ON audit_logs;
        DROP FUNCTION IF EXISTS fail_allowlist_audit();
      `);
    }
  });

  it('cross-tenant recipient 404; audit pagination tie-breaker stable', async () => {
    const [foreign] = await ctx.ds.query(
      `INSERT INTO agents (handle, display_name, tenant_id)
       VALUES ('muse-pg-foreign2', 'Foreign', $1) RETURNING id`, [ORG_B]);
    const res = await ctx.req('POST', `${base}/allowlist`, {
      cookie: ctx.ownerCookie,
      body: { senderAgentId: senderId, recipientAgentId: foreign.id },
    });
    expect(res.status).toBe(404);

    // Same created_at for every row: id DESC must page without
    // repeats or gaps.
    await ctx.ds.query(
      `INSERT INTO audit_logs
         (tenant_id, actor, action, target_type, target_id, created_at)
       SELECT tenant_id, 'system', 'evt.tie', 'queue', 'q-' || g,
              '2026-12-22T00:00:00Z'
         FROM (SELECT tenant_id FROM agents WHERE id = $1) t,
              generate_series(1, 5) g`, [senderId]);
    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = await ctx.req(
        'GET',
        `${base}/audit-logs?action=evt.tie&limit=2&offset=${offset}`,
        { cookie: ctx.adminCookie });
      expect(page.body.total).toBe(5);
      const data = page.body.data as unknown as
        Array<{ targetId: string }>;
      seen.push(...data.map((r) => r.targetId));
    }
    expect(new Set(seen).size).toBe(5);
    const again = await ctx.req(
      'GET', `${base}/audit-logs?action=evt.tie&limit=5`,
      { cookie: ctx.adminCookie });
    const againIds = (again.body.data as unknown as
      Array<{ targetId: string }>).map((r) => r.targetId);
    expect(againIds).toEqual(seen);
  });

  it('senderCounts + pair filter exact beyond first page', async () => {
    // Seed 54 filler rows so the target sender's 2 rows sit
    // beyond a 50-row page; counts must stay exact and the
    // pair filter must still find the duplicate pair. Direct
    // SQL seeding only — behaviour under test is the read API.
    const [{ tenant_id: tenantId }] = await ctx.ds.query(
      'SELECT tenant_id FROM agents WHERE id = $1', [senderId]);
    const seedAgent = async (handle: string): Promise<string> => {
      const [row] = await ctx.ds.query(
        `INSERT INTO agents (handle, display_name, tenant_id)
         VALUES ($1, $1, $2) RETURNING id`, [handle, tenantId]);
      return row.id as string;
    };
    const fillerId = await seedAgent('muse-pg-filler');
    const targetId = await seedAgent('muse-pg-target');
    const bulk = await ctx.ds.query(
      `INSERT INTO agents (handle, display_name, tenant_id)
       SELECT 'muse-pg-bulk-' || g, 'Bulk', $1
         FROM generate_series(1, 54) g RETURNING id`, [tenantId]);
    const bulkIds = bulk.map((r: { id: string }) => r.id);
    try {
      await ctx.ds.query(
        `INSERT INTO allowlist_entries
           (tenant_id, sender_agent_id, recipient_agent_id, created_at)
         SELECT $1, $2, rid,
                '2026-12-22T00:00:00Z'::timestamptz +
                  ord * interval '1 second'
           FROM unnest($3::uuid[]) WITH ORDINALITY AS t(rid, ord)`,
        [tenantId, fillerId, bulkIds]);
      await ctx.ds.query(
        `INSERT INTO allowlist_entries
           (tenant_id, sender_agent_id, recipient_agent_id, created_at)
         VALUES ($1, $2, $3, '2026-12-22T00:02:00Z'),
                ($1, $2, $4, '2026-12-22T00:02:01Z')`,
        [tenantId, targetId, recipientId, bulkIds[0]]);

      const page1 = await ctx.req(
        'GET', `${base}/allowlist?limit=50`,
        { cookie: ctx.ownerCookie });
      expect(page1.status).toBe(200);
      expect(page1.body.total).toBe(56);
      expect(page1.body.data).toHaveLength(50);
      expect(page1.body.senderCounts).toContainEqual({
        senderAgentId: fillerId, senderEntryCount: 54,
      });
      expect(page1.body.senderCounts).toContainEqual({
        senderAgentId: targetId, senderEntryCount: 2,
      });

      const pair = await ctx.req(
        'GET',
        `${base}/allowlist?senderAgentId=${targetId}` +
          `&recipientAgentId=${recipientId}&limit=1`,
        { cookie: ctx.ownerCookie });
      expect(pair.body.total).toBe(1);

      const page2 = await ctx.req(
        'GET', `${base}/allowlist?limit=50&offset=50`,
        { cookie: ctx.ownerCookie });
      const targetRows = (page2.body.data as unknown as
        Array<Record<string, unknown>>)
        .filter((r) => r.senderAgentId === targetId);
      expect(targetRows).toHaveLength(2);
      expect(targetRows.every(
        (r) => r.senderEntryCount === 2 && r.isLastForSender === false))
        .toBe(true);
    } finally {
      await ctx.ds.query(
        `DELETE FROM agents WHERE handle LIKE 'muse-pg-bulk-%'
            OR id IN ($1, $2)`, [fillerId, targetId]);
    }
  });
});
