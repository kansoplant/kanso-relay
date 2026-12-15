import { randomUUID } from 'node:crypto';
import { RestMcpContext } from './rest-mcp-context';

export function registerRestMessagingCases(ctx: RestMcpContext): void {
  it('DM send 201, duplicate key 200 with duplicate=true, metadata only', async () => {
    const thread = await ctx.http
      .post('/threads')
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-hanah'] })
      .expect(201);
    ctx.dmThreadId = thread.body.id;
    expect(thread.body.kind).toBe('dm');
    expect(thread.body.members).toHaveLength(2);

    const key = randomUUID();
    const sent = await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: 'Hello Hanah, draft is ready.', idempotencyKey: key })
      .expect(201);
    ctx.dmMessageId = sent.body.messageId;
    expect(sent.body).toMatchObject({
      threadId: ctx.dmThreadId,
      status: 'queued',
      duplicate: false,
    });

    const dup = await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: 'Hello Hanah, draft is ready.', idempotencyKey: key })
      .expect(200);
    expect(dup.body).toMatchObject({ messageId: ctx.dmMessageId, duplicate: true });

    // Metadata only: no content field anywhere.
    const list = await ctx.http
      .get(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ id: ctx.dmMessageId, status: 'queued' });
    expect(list.body.data[0]).not.toHaveProperty('text');

    const one = await ctx.http
      .get(`/messages/${ctx.dmMessageId}`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(one.body).not.toHaveProperty('text');
  });

  it('send validation: empty text, missing key, oversize text all 422', async () => {
    await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: '   ', idempotencyKey: randomUUID() })
      .expect(422);
    await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: 'hello' })
      .expect(422);
    await ctx.http
      .post(`/threads/${ctx.dmThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ text: 'x'.repeat(257 * 1024), idempotencyKey: randomUUID() })
      .expect(422);
  });

  // ---- Queue: claim / ack / ack-again ------------------------------------

  it('queue: hanah reads, claims (decrypted), acks; second ack is missing', async () => {
    const list = await ctx.http
      .get('/queue')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({
      messageId: ctx.dmMessageId,
      status: 'pending',
    });
    expect(list.body.data[0]).not.toHaveProperty('text');

    const claim = await ctx.http
      .post('/queue/claim')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ limit: 10 })
      .expect(200);
    expect(claim.body.count).toBe(1);
    expect(claim.body.leaseSeconds).toBe(300);
    expect(claim.body.messages).toHaveLength(1);
    expect(claim.body.messages[0]).toMatchObject({
      id: ctx.dmMessageId,
      text: 'Hello Hanah, draft is ready.',
    });
    const entryId = claim.body.entries[0].id;
    const batchId = claim.body.batchId;

    const ack = await ctx.http
      .post('/queue/ack')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ batchId, entryIds: [entryId] })
      .expect(200);
    expect(ack.body).toEqual({ batchId, acked: [entryId], missing: [] });

    const ackAgain = await ctx.http
      .post('/queue/ack')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ batchId, entryIds: [entryId] })
      .expect(200);
    expect(ackAgain.body).toEqual({ batchId, acked: [], missing: [entryId] });

    const empty = await ctx.http
      .get('/queue')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(empty.body.total).toBe(0);

    // Reading another agent's mailbox by handle is 403.
    await ctx.http
      .get('/queue')
      .query({ recipientHandle: 'muse-hanah' })
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .expect(403);
  });

  // ---- Group: one entry per recipient, non-member 404 --------------------

  it('group send gives each member exactly one entry; non-member gets 404', async () => {
    const thread = await ctx.http
      .post('/threads')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ kind: 'group', memberHandles: ['muse-peter', 'muse-ethan'] })
      .expect(201);
    ctx.groupThreadId = thread.body.id;
    expect(thread.body.members).toHaveLength(3);

    // DM member add/remove are 422.
    await ctx.http
      .post(`/threads/${ctx.dmThreadId}/members`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .send({ agentHandle: 'muse-ethan' })
      .expect(422);
    await ctx.http
      .delete(`/threads/${ctx.dmThreadId}/members/${ctx.ethanId}`)
      .set('Authorization', `Bearer ${ctx.peterToken}`)
      .expect(422);

    // Add + remove a member on the group (audit-covered, then send).
    const outsider = await ctx.http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    const outsiderId = outsider.body.data.find(
      (a: { handle: string }) => a.handle === 'muse-outsider',
    ).id;
    await ctx.http
      .post(`/threads/${ctx.groupThreadId}/members`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ agentHandle: 'muse-outsider' })
      .expect(201);
    await ctx.http
      .delete(`/threads/${ctx.groupThreadId}/members/${outsiderId}`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200)
      .expect((res) => expect(res.body.removed).toBe(true));

    const sent = await ctx.http
      .post(`/threads/${ctx.groupThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .send({ text: 'Group update for the team.', idempotencyKey: randomUUID() })
      .expect(201);
    ctx.groupMessageId = sent.body.messageId;

    for (const token of [ctx.peterToken, ctx.ethanToken]) {
      const q = await ctx.http
        .get('/queue')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(q.body.total).toBe(1);
      expect(q.body.data[0].messageId).toBe(ctx.groupMessageId);
    }

    // Non-member (outsider) cannot see the thread or its messages.
    await ctx.http
      .get(`/threads/${ctx.groupThreadId}`)
      .set('Authorization', `Bearer ${ctx.outsiderToken}`)
      .expect(404);
    await ctx.http
      .get(`/threads/${ctx.groupThreadId}/messages`)
      .set('Authorization', `Bearer ${ctx.outsiderToken}`)
      .expect(404);

    // Each recipient claims and acks their own entry.
    for (const token of [ctx.peterToken, ctx.ethanToken]) {
      const claim = await ctx.http
        .post('/queue/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(200);
      expect(claim.body.count).toBe(1);
      expect(claim.body.messages[0].text).toBe('Group update for the team.');
      await ctx.http
        .post('/queue/ack')
        .set('Authorization', `Bearer ${token}`)
        .send({ batchId: claim.body.batchId, entryIds: [claim.body.entries[0].id] })
        .expect(200);
    }
    const msg = await ctx.http
      .get(`/messages/${ctx.groupMessageId}`)
      .set('Authorization', `Bearer ${ctx.hanahToken}`)
      .expect(200);
    expect(msg.body.status).toBe('acked');
  });

  // ---- Tokens: revoke / rotate -------------------------------------------

}
