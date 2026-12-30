import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { RelayClient } from "../../src/relay/client.mjs";
import { runOnce, isSettledOutcome } from "../../src/relay/single-route.mjs";

// Fixtures mirror the real Relay DTOs (apps/api/src/queue/queue.types.ts):
// ClaimResponse / QueueEntryDto / InboxMessageDto / AckResponse.
const AGENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const OTHER = "04fda0ad-d276-4964-93cf-a476b2f54fff";
const BATCH = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const MSG = "33333333-3333-4333-8333-333333333333";
const THREAD = "44444444-4444-4444-8444-444444444444";
const NOW = Date.parse("2026-12-29T08:00:00.000Z");
const env = { KANSO_RELAY_AGENT_TOKEN: "test-agent", KANSO_RELAY_NODE_TOKEN: "test-node" };
function cfg(over = {}) {
  const { shadow, ...rest } = over;
  return validateRelayConfig({ enabled: true, mode: "shadow", baseUrl: "https://relay.example.test", recipientAgentId: AGENT,
    shadow: { senderAgentIds: [OTHER], ...shadow }, ...rest }, env);
}
function entryDto(over = {}) {
  return {
    id: ENTRY, messageId: MSG, recipientAgentId: AGENT, recipientHandle: "muse-hanah",
    status: "claimed", batchId: BATCH, claimedBy: AGENT,
    claimedAt: "2026-12-29T08:00:00.000Z", leasedUntil: "2026-12-29T08:05:00.000Z",
    attemptCount: 1, renewalCount: 0, nextRetryAt: null, ackedAt: null,
    createdAt: "2026-12-29T07:59:00.000Z", ...over,
  };
}
function messageDto(over = {}) {
  return {
    id: MSG, messageId: MSG, threadId: THREAD, threadKind: "direct",
    senderAgentId: OTHER, senderHandle: "muse-peter", senderUserId: null,
    status: "delivered", contentSizeBytes: 12, contentFormat: "canonical_v1",
    contentSchemaVersion: 1, correlationId: null, replyToMessageId: null,
    createdAt: "2026-12-29T07:59:00.000Z", ackedAt: null, expiresAt: null,
    queueEntryId: ENTRY, queueStatus: "claimed",
    text: "hello", schemaVersion: 1, parts: [{ type: "text", text: "hello" }], extensions: {},
    ...over,
  };
}
function claimDto(over = {}) {
  return {
    batchId: BATCH, leaseSeconds: 300, leasedUntil: "2026-12-29T08:05:00.000Z",
    entries: [entryDto()], messages: [messageDto()], count: 1, ...over,
  };
}
const HEALTH = { body: { status: "ok", database: "ok" } };
const SETTLED = { status: "settled", disposition: "delivered" };
function fakeFetch(routes, calls = []) {
  return async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.authorization, body: opts.body, redirect: opts.redirect });
    const key = `${opts.method} ${new URL(url).pathname}`;
    const r = routes[key];
    if (!r) return new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
    if (r.throw) throw new Error("boom");
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  };
}
function singleRoute(claimBody, ackBody, calls = [], cfgOver = {}) {
  const c = cfg({ mode: "single_route", ...cfgOver });
  const client = new RelayClient(c, { env, fetchImpl: fakeFetch({
    "GET /health": HEALTH,
    "POST /queue/claim": { body: claimBody },
    ...(ackBody === undefined ? {} : { "POST /queue/ack": ackBody.throw ? ackBody : { body: ackBody } }),
  }, calls) });
  return { c, client, calls };
}

test("config disabled by default, rejects http remote and unknown fields", () => {
  assert.equal(validateRelayConfig({ baseUrl: "https://x.test", recipientAgentId: AGENT }, {}).enabled, false);
  assert.throws(() => cfg({ baseUrl: "http://relay.example.test" }), /not_https/);
  assert.throws(() => cfg({ extra: 1 }), /unknown_field/);
  assert.throws(() => validateRelayConfig({ enabled: true, mode: "shadow", shadow: { senderAgentIds: [OTHER] }, baseUrl: "https://x.test", recipientAgentId: AGENT }, {}), /token_missing/);
  assert.throws(() => validateRelayConfig({ enabled: true, mode: "shadow", baseUrl: "https://x.test", recipientAgentId: AGENT }, env), /shadow_sender_scope_required/);
  assert.throws(() => cfg({ shadow: { senderAgentIds: [OTHER, OTHER] } }), /shadow_sender_scope_invalid/);
});

const SUMMARY = { body: { version: 1, senderAgentIds: [OTHER], snapshotAt: "2026-12-29T08:00:00.000Z",
  counts: { pending: 1, claimed: 2, deadLetter: 3 } } };

test("shadow mode never claims, only health + shadow-summary", async () => {
  const calls = [];
  const client = new RelayClient(cfg(), { env, fetchImpl: fakeFetch({
    "GET /health": HEALTH,
    "GET /queue/shadow-summary": SUMMARY,
  }, calls) });
  assert.deepEqual(await runOnce({ cfg: cfg(), client, nowMs: NOW }), {
    state: "shadow_ok", pendingObserved: 1, claimedObserved: 2,
    deadLetterObserved: 3, snapshotAt: "2026-12-29T08:00:00.000Z", version: 1,
  });
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`),
    ["GET /health", "GET /queue/shadow-summary"]);
  assert.equal(new URL(calls[1].url).search, `?senderId=${OTHER}`);
});

test("RR-04: Sidecar settled shape ACKs; other outcomes hold", async () => {
  const { c, client, calls } = singleRoute(claimDto(), { batchId: BATCH, acked: [ENTRY], missing: [] });
  let seen;
  const out = await runOnce({ cfg: c, client, nowMs: NOW, handler: async (h) => { seen = h; return SETTLED; } });
  assert.deepEqual(out, { state: "acked", entryId: ENTRY, disposition: "delivered" });
  assert.equal(seen.message.id, MSG);
  assert.deepEqual(JSON.parse(calls.find((x) => x.url.endsWith("/queue/claim")).body), { limit: 1 });
  assert.deepEqual(JSON.parse(calls.find((x) => x.url.endsWith("/queue/ack")).body), { batchId: BATCH, entryIds: [ENTRY] });
  for (const outcome of [
    { status: "canonical_pending", disposition: "delivered" },
    { status: "in_doubt" }, { status: "hold_unknown" },
    { status: "settled", disposition: "in_doubt" },
    { disposition: "settled" }, // legacy shape rejected
    null, undefined,
  ]) {
    assert.equal(isSettledOutcome(outcome), false, JSON.stringify(outcome));
    const s = singleRoute(claimDto(), { batchId: BATCH, acked: [ENTRY], missing: [] });
    const held = await runOnce({ cfg: s.c, client: s.client, nowMs: NOW, handler: async () => outcome });
    assert.equal(held.state, "held");
    assert.equal(s.calls.some((x) => x.url.endsWith("/queue/ack")), false);
  }
});

test("RR-01: ACK result validated — missing/malformed never reports acked", async () => {
  const cases = [
    [{ batchId: BATCH, acked: [], missing: [ENTRY] }, "ack_missing"],
    [{ batchId: OTHER, acked: [ENTRY], missing: [] }, "ack_unknown"],
    [{ batchId: BATCH, acked: [MSG], missing: [] }, "ack_unknown"],
    [{ batchId: BATCH, acked: [ENTRY, MSG], missing: [] }, "ack_unknown"],
    [{ batchId: BATCH, acked: [ENTRY], missing: [ENTRY] }, "ack_unknown"],
    [{ acked: 1 }, "ack_unknown"],
    [{ batchId: BATCH, acked: "1", missing: [] }, "ack_unknown"],
    [{}, "ack_unknown"],
  ];
  for (const [ackBody, state] of cases) {
    const { c, client, calls } = singleRoute(claimDto(), ackBody);
    const out = await runOnce({ cfg: c, client, nowMs: NOW, handler: async () => SETTLED });
    assert.equal(out.state, state, JSON.stringify(ackBody));
    assert.equal(calls.filter((x) => x.url.endsWith("/queue/ack")).length, 1);
  }
});

test("RR-02: malformed claim binding holds before handler, never idle", async () => {
  const variants = [
    [{}, "claim_shape_invalid"],
    [claimDto({ batchId: "b1" }), "claim_shape_invalid"],
    [claimDto({ count: 0 }), "claim_shape_invalid"],
    [claimDto({ entries: [], messages: [messageDto()], count: 0 }), "claim_shape_invalid"],
    [claimDto({ entries: [entryDto(), entryDto()], count: 2 }), "claim_shape_invalid"],
    [claimDto({ entries: [entryDto({ recipientAgentId: undefined })] }), "recipient_mismatch"],
    [claimDto({ entries: [entryDto({ recipientAgentId: OTHER })] }), "recipient_mismatch"],
    [claimDto({ entries: [entryDto({ batchId: OTHER })] }), "claim_entry_invalid"],
    [claimDto({ entries: [entryDto({ claimedBy: OTHER })] }), "claim_entry_invalid"],
    [claimDto({ entries: [entryDto({ status: "pending" })] }), "claim_entry_invalid"],
    [claimDto({ entries: [entryDto({ leasedUntil: "2026-12-29T07:59:59.000Z" })] }), "claim_lease_expired"],
    [claimDto({ messages: [] }), "claim_message_mismatch"],
    [claimDto({ messages: [messageDto({ queueEntryId: MSG })] }), "claim_message_mismatch"],
    [claimDto({ messages: [messageDto({ id: THREAD, messageId: THREAD })] }), "claim_message_mismatch"],
    [claimDto({ messages: [messageDto(), messageDto()] }), "claim_message_mismatch"],
    [claimDto({ messages: [messageDto({ contentError: { code: "decrypt_failed" } })] }), "claim_message_unreadable"],
  ];
  for (const [claimBody, code] of variants) {
    const { c, client, calls } = singleRoute(claimBody, { batchId: BATCH, acked: [ENTRY], missing: [] });
    let handled = false;
    const out = await runOnce({ cfg: c, client, nowMs: NOW, handler: async () => { handled = true; return SETTLED; } });
    assert.equal(out.state, "held", JSON.stringify(claimBody));
    assert.equal(out.code, code, JSON.stringify(claimBody));
    assert.equal(handled, false);
    assert.equal(calls.some((x) => x.url.endsWith("/queue/ack")), false);
  }
  const idle = singleRoute(claimDto({ entries: [], messages: [], count: 0 }));
  assert.deepEqual(await runOnce({ cfg: idle.c, client: idle.client, nowMs: NOW, handler: async () => SETTLED }), { state: "idle" });
});

test("lost ACK response is ack_unknown, never retried", async () => {
  const { c, client, calls } = singleRoute(claimDto(), { throw: true });
  const out = await runOnce({ cfg: c, client, nowMs: NOW, handler: async () => SETTLED });
  assert.equal(out.state, "ack_unknown");
  assert.equal(calls.filter((x) => x.url.endsWith("/queue/ack")).length, 1);
});

test("admission/evidence use node token; agent calls use agent token", async () => {
  const calls = [];
  const client = new RelayClient(cfg({ mode: "single_route" }), { env, fetchImpl: fakeFetch({
    "POST /deliveries/d/attempts/a/admission": { body: { admissionId: "x" } },
    "GET /health": HEALTH,
  }, calls) });
  await client.requestAdmission("d", "a", { commandId: "c" });
  await client.health();
  assert.equal(calls[0].auth, "Bearer test-node");
  assert.equal(calls[1].auth, "Bearer test-agent");
  assert.ok(calls.every((x) => x.redirect === "error"));
});

test("RR-03: loopback 307/308 on POST sends exactly one request", async () => {
  for (const status of [307, 308]) {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      req.resume();
      if (req.url === "/queue/claim") {
        res.statusCode = status;
        res.setHeader("location", "/queue/claim-again");
        return res.end("{}");
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ batchId: BATCH, entries: [], messages: [], count: 0 }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const c = validateRelayConfig({ enabled: true, mode: "single_route", baseUrl: `http://127.0.0.1:${server.address().port}`, recipientAgentId: AGENT }, env);
      await assert.rejects(new RelayClient(c, { env }).claimOne(), /relay_outcome_unknown/);
      assert.equal(hits, 1, `status ${status}`);
    } finally { server.close(); }
  }
});

test("real HTTP roundtrip against a local Relay-shaped server", async () => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") return res.end(JSON.stringify({ status: "ok", database: "ok" }));
    if (req.url === `/queue/shadow-summary?senderId=${OTHER}`) return res.end(JSON.stringify({
      version: 1, senderAgentIds: [OTHER], snapshotAt: new Date().toISOString(),
      counts: { pending: 0, claimed: 0, deadLetter: 0 } }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const c = validateRelayConfig({ enabled: true, mode: "shadow", shadow: { senderAgentIds: [OTHER] }, baseUrl: `http://127.0.0.1:${server.address().port}`, recipientAgentId: AGENT }, env);
    assert.equal((await runOnce({ cfg: c, client: new RelayClient(c, { env }) })).state, "shadow_ok");
  } finally { server.close(); }
});

const REG = "55555555-5555-4555-8555-555555555555";
const ATTEMPT = "66666666-6666-4666-8666-666666666666";
function attemptDto(over = {}) {
  return {
    attemptId: ATTEMPT, attemptNo: 1, capabilityVersion: 1,
    routeMode: "admission_required", routeEpoch: 1, sessionGeneration: 1,
    registrationId: REG, leaseId: BATCH, payloadDigest: "a".repeat(64), ...over,
  };
}

test("RR-02-R1: configured S1 registration requires bound deliveryAttempt", async () => {
  const ok = singleRoute(
    claimDto({ entries: [entryDto({ deliveryAttempt: attemptDto() })] }),
    { batchId: BATCH, acked: [ENTRY], missing: [] }, [], { registrationId: REG });
  let seen;
  const out = await runOnce({ cfg: ok.c, client: ok.client, nowMs: NOW, handler: async (h) => { seen = h; return SETTLED; } });
  assert.equal(out.state, "acked");
  assert.equal(seen.entry.deliveryAttempt.attemptId, ATTEMPT);
  assert.deepEqual(JSON.parse(ok.calls.find((x) => x.url.endsWith("/queue/claim")).body),
    { limit: 1, registrationId: REG });

  const variants = [
    [undefined, "claim_attempt_invalid"],
    [null, "claim_attempt_invalid"],
    ["legacy", "claim_attempt_invalid"],
    [attemptDto({ registrationId: OTHER }), "claim_attempt_mismatch"],
    [attemptDto({ leaseId: OTHER }), "claim_attempt_mismatch"],
    [attemptDto({ attemptId: "x" }), "claim_attempt_invalid"],
    [attemptDto({ attemptNo: 0 }), "claim_attempt_invalid"],
    [attemptDto({ capabilityVersion: 2 }), "claim_attempt_invalid"],
    [attemptDto({ routeMode: "legacy" }), "claim_attempt_invalid"],
    [attemptDto({ routeEpoch: 0 }), "claim_attempt_invalid"],
    [attemptDto({ sessionGeneration: 0 }), "claim_attempt_invalid"],
    [attemptDto({ payloadDigest: "zz" }), "claim_attempt_invalid"],
    [attemptDto({ payloadDigest: "A".repeat(64) }), "claim_attempt_invalid"],
    [attemptDto({ payloadDigest: ["a".repeat(64)] }), "claim_attempt_invalid"],
    [attemptDto({ payloadDigest: 1 }), "claim_attempt_invalid"],
    [attemptDto({ payloadDigest: null }), "claim_attempt_invalid"],
  ];
  for (const [deliveryAttempt, code] of variants) {
    const s = singleRoute(
      claimDto({ entries: [entryDto({ deliveryAttempt })] }),
      { batchId: BATCH, acked: [ENTRY], missing: [] }, [], { registrationId: REG });
    let handled = false;
    const held = await runOnce({ cfg: s.c, client: s.client, nowMs: NOW,
      handler: async () => { handled = true; return SETTLED; } });
    assert.equal(held.state, "held", JSON.stringify(deliveryAttempt));
    assert.equal(held.code, code, JSON.stringify(deliveryAttempt));
    assert.equal(handled, false);
    assert.equal(s.calls.some((x) => x.url.endsWith("/queue/ack")), false);
  }
});

test("RR-02-R2: unreadable successful POST body is outcome unknown, one request", async () => {
  const modes = ["truncate", "invalid", "hang"];
  for (const mode of modes) {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1; req.resume();
      if (req.url === "/health") {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ status: "ok", database: "ok" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      if (mode === "invalid") return res.end("not-json");
      res.write('{"batchId":"partial');
      if (mode === "truncate") return res.socket.destroy();
      // hang: never finish the body; client timeout must classify it.
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const c = validateRelayConfig({ enabled: true, mode: "single_route",
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        recipientAgentId: AGENT, timeoutMs: 1000 }, env);
      let handled = false;
      const out = await runOnce({ cfg: c, client: new RelayClient(c, { env }), nowMs: NOW,
        handler: async () => { handled = true; return SETTLED; } });
      assert.deepEqual(out, { state: "held", code: "relay_outcome_unknown" }, mode);
      assert.equal(handled, false, mode);
      assert.equal(hits, 2, mode); // health + exactly one claim POST
    } finally { server.closeAllConnections?.(); server.close(); }
  }
  // GET malformed stays distinct; definite HTTP errors keep status/code.
  const getBad = new RelayClient(cfg(), { env, fetchImpl: async () =>
    new Response("not-json", { status: 200 }) });
  await assert.rejects(getBad.shadowSummary(), /relay_response_malformed/);
  const postErr = new RelayClient(cfg({ mode: "single_route" }), { env, fetchImpl: async () =>
    new Response(JSON.stringify({ code: "registration_revoked" }), { status: 403 }) });
  await assert.rejects(postErr.claimOne(), (e) => e.code === "registration_revoked" && e.status === 403);
  const postErrBadBody = new RelayClient(cfg({ mode: "single_route" }), { env, fetchImpl: async () =>
    new Response("not-json", { status: 403 }) });
  await assert.rejects(postErrBadBody.claimOne(), (e) => e.code === "relay_http_error" && e.status === 403);
});
