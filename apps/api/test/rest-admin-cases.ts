import { randomUUID } from 'node:crypto';
import { RestMcpContext } from './rest-mcp-context';

export function registerRestAdminCases(ctx: RestMcpContext): void {
  // ---- Health & identity -------------------------------------------------

  it('GET /health returns the minimal public shape without auth (no queue fields)', async () => {
    const res = await ctx.http.get('/health').expect(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      database: 'ok',
    });
    // Queue depth is not public (finding 4.7c) — it lives on
    // GET /admin/health; see security-hardening.e2e-spec.ts.
    expect(res.body).not.toHaveProperty('queueDepth');
    expect(res.body).not.toHaveProperty('deadLetterCount');
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('GET /me: 401 without token, 401 for unknown token, 200 for admin', async () => {
    await ctx.http
      .get('/me')
      .expect(401)
      .expect((res) => {
        expect(res.body.error.code).toBe('UNAUTHORIZED');
      });
    await ctx.http
      .get('/me')
      .set('Authorization', 'Bearer kr_0000000000000000000000000000000000000000000000000000000000000000')
      .expect(401);
    const res = await ctx.http
      .get('/me')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(res.body).toEqual({
      agentId: ctx.hanahId,
      handle: 'muse-hanah',
      displayName: 'Hanah — Chief Agent',
      title: null,
      scope: 'admin',
      status: 'active',
    });
  });

  // ---- Admin: agents & tokens --------------------------------------------

  it('admin creates agents; duplicate handle 409, bad handle 422', async () => {
    const peter = await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'muse-peter', displayName: 'Peter' })
      .expect(201);
    ctx.peterId = peter.body.id;
    expect(peter.body).toMatchObject({ handle: 'muse-peter', status: 'active' });

    await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'muse-peter' })
      .expect(409)
      .expect((res) => expect(res.body.error.code).toBe('DUPLICATE_REQUEST'));

    await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'BAD HANDLE' })
      .expect(422)
      .expect((res) => expect(res.body.error.code).toBe('VALIDATION_ERROR'));

    const ethan = await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'muse-ethan', displayName: 'Ethan' })
      .expect(201);
    ctx.ethanId = ethan.body.id;

    await ctx.http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ handle: 'muse-outsider', displayName: 'Outsider' })
      .expect(201);

    const list = await ctx.http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(4);
    expect(list.body.data.map((a: { handle: string }) => a.handle).sort()).toEqual([
      'muse-ethan',
      'muse-hanah',
      'muse-outsider',
      'muse-peter',
    ]);
  });

  it('admin issues tokens (plaintext once); list shows prefix only', async () => {
    const issued = await ctx.http
      .post(`/admin/agents/${ctx.peterId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ scope: 'messaging' })
      .expect(201);
    ctx.peterToken = issued.body.token;
    expect(ctx.peterToken.startsWith('kr_')).toBe(true);
    expect(issued.body).toMatchObject({ agentId: ctx.peterId, scope: 'messaging' });

    const ethanIssued = await ctx.http
      .post(`/admin/agents/${ctx.ethanId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(201);
    ctx.ethanToken = ethanIssued.body.token;

    // Token for the non-member outsider (used for the 404 checks below).
    const agentsList = await ctx.http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    const outsiderId = agentsList.body.data.find(
      (a: { handle: string }) => a.handle === 'muse-outsider',
    ).id;
    const outsiderTokenRes = await ctx.http
      .post(`/admin/agents/${outsiderId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(201);
    ctx.outsiderToken = outsiderTokenRes.body.token;

    const list = await ctx.http
      .get(`/admin/agents/${ctx.peterId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    // `tokenPrefix` is `kr_` + 4 hex chars of the plaintext token.
    expect(list.body.data[0].tokenPrefix).toMatch(/^kr_[0-9a-f]{4}$/);
    expect(list.body.data[0]).not.toHaveProperty('token');
    expect(list.body.data[0]).not.toHaveProperty('tokenHash');

    await ctx.http
      .post(`/admin/agents/${randomUUID()}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(404);

    await ctx.http
      .post(`/admin/agents/${ctx.peterId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ expiresAt: '2020-01-01T00:00:00.000Z' })
      .expect(422);
  });

  it('messaging token on an admin endpoint is 403', async () => {
    await ctx.http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));
  });

  // ---- DM: send, duplicate, metadata reads -------------------------------

}

export function registerRestAdminLifecycleCases(ctx: RestMcpContext): void {
  it('revoked token is 403 (idempotent revoke); rotated old token is 403', async () => {
    const second = await ctx.http
      .post(`/admin/agents/${ctx.peterId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(201);
    const secondToken = second.body.token;
    const secondId = second.body.tokenId;

    await ctx.http
      .post(`/admin/tokens/${secondId}/revoke`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(200);
    await ctx.http
      .post(`/admin/tokens/${secondId}/revoke`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(200);
    await ctx.http
      .get('/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));

    const firstList = await ctx.http
      .get(`/admin/agents/${ctx.peterId}/tokens`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    const firstTokenId = firstList.body.data.find(
      (t: { revokedAt: string | null }) => t.revokedAt === null,
    ).id;
    const rotated = await ctx.http
      .post(`/admin/tokens/${firstTokenId}/rotate`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(201);
    expect(rotated.body.rotatedTokenId).toBe(firstTokenId);
    // Old token no longer works; switch to the rotated one.
    await ctx.http
      .get('/me')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .expect(403);
    ctx.peterToken = rotated.body.token;
  });

  // ---- Break-glass purge / inspect ---------------------------------------

  it('break-glass inspect returns redacted metadata; purge deletes; both audited', async () => {
    const sent = await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: 'Sensitive draft, please delete.', idempotencyKey: randomUUID() })
      .expect(201);
    const targetId = sent.body.messageId;

    await ctx.http
      .post(`/admin/messages/${targetId}/inspect`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(422);
    const inspected = await ctx.http
      .post(`/admin/messages/${targetId}/inspect`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ reason: 'Stuck message, need content to debug' })
      .expect(200);
    expect(inspected.body).toMatchObject({ contentRedacted: true });
    expect(inspected.body).not.toHaveProperty('text');
    expect(inspected.body).not.toHaveProperty('parts');
    expect(inspected.body).not.toHaveProperty('extensions');
    expect(JSON.stringify(inspected.body)).not.toContain('Sensitive draft');

    await ctx.http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(422);
    const purged = await ctx.http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ reason: 'Owner requested deletion of sensitive message' })
      .expect(200);
    expect(purged.body).toEqual({ purged: true, messageId: targetId });

    await ctx.http
      .get(`/messages/${targetId}`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(404);
    await ctx.http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ reason: 'again' })
      .expect(404);

    const inspectLogs = await ctx.http
      .get('/admin/audit-logs')
      .query({ action: 'message.inspect', targetId })
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(inspectLogs.body.total).toBe(1);
    expect(inspectLogs.body.data[0]).toMatchObject({
      action: 'message.inspect',
      targetId,
    });
    expect(JSON.stringify(inspectLogs.body)).not.toContain(
      'Sensitive draft',
    );

    const purgeLogs = await ctx.http
      .get('/admin/audit-logs')
      .query({ action: 'message.purge', targetId })
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(purgeLogs.body.total).toBe(1);

    const queues = await ctx.http
      .get('/admin/queues')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(typeof queues.body.totalPending).toBe('number');
    expect(Array.isArray(queues.body.byAgent)).toBe(true);

    const dead = await ctx.http
      .get('/admin/queues/dead-letter')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(dead.body.total).toBe(0);
  });

  // ---- Admin retention trigger (CODE-REVIEW-REMEDIATION-2026-12-08, 4.5) --

  it('POST /admin/retention/run: 200 with counts for admin, 403 for messaging token, audited', async () => {
    const res = await ctx.http
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({})
      .expect(200);
    expect(res.body).toMatchObject({
      markedExpired: expect.any(Number),
      purgedExpired: expect.any(Number),
      purgedAcked: expect.any(Number),
      purgedDeadLetter: expect.any(Number),
      purgedAudit: expect.any(Number),
    });

    await ctx.http
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({})
      .expect(403)
      .expect((r) => expect(r.body.error.code).toBe('FORBIDDEN'));

    const logs = await ctx.http
      .get('/admin/audit-logs')
      .query({ action: 'retention.run' })
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(logs.body.total).toBeGreaterThanOrEqual(1);
    expect(logs.body.data[0]).toMatchObject({
      action: 'retention.run',
      actor: 'muse-hanah',
    });
  });

  // ---- MCP over JSON-RPC ---------------------------------------------------

}
