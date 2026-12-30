import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { RelayClient, endpointAllowedForMode } from "../../src/relay/client.mjs";
import { runShadowLoop, shadowDelayMs } from "../../src/relay/shadow-loop.mjs";
import { acquireInstanceLock } from "../../src/relay/instance-lock.mjs";
import { metadataLine } from "../../src/relay/log.mjs";
import { main } from "../../src/entrypoint.mjs";

const AGENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const REG = "55555555-5555-4555-8555-555555555555";
const SENDER = "04fda0ad-d276-4964-93cf-a476b2f54fff";
const env = { KANSO_RELAY_AGENT_TOKEN: "agent-secret-value", KANSO_RELAY_NODE_TOKEN: "node-secret-value" };
const summary = () => ({
  version: 1, senderAgentIds: [SENDER], snapshotAt: new Date().toISOString(),
  counts: { pending: 1, claimed: 0, deadLetter: 0 },
});
function cfg(over = {}) {
  const { shadow, ...rest } = over;
  return validateRelayConfig({
    version: 1, enabled: true, mode: "shadow",
    baseUrl: "https://relay.example.test", recipientAgentId: AGENT,
    registrationId: REG, shadow: { senderAgentIds: [SENDER], ...shadow }, ...rest,
  }, env);
}
function tempConfig(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "daemon-a-"));
  const path = join(dir, "config.json");
  const write = (o = {}) => writeFileSync(path, JSON.stringify({
    version: 1, mode: "disabled", baseUrl: "https://relay.example.test",
    recipientAgentId: AGENT, registrationId: REG,
    ...over, ...o,
    shadow: { senderAgentIds: [SENDER], ...(over.shadow ?? {}), ...(o.shadow ?? {}) },
  }));
  write();
  return { dir, path, write };
}
const noFetch = async () => { throw new Error("network must not be called"); };

test("config v1: modes, defaults, unknown fields, thresholds", () => {
  const d = validateRelayConfig({ baseUrl: "https://x.test", recipientAgentId: AGENT }, {});
  assert.equal(d.mode, "disabled");
  assert.equal(d.enabled, false);
  assert.deepEqual({ ...d.shadow }, {
    senderAgentIds: [],
    intervalMs: 60000, maxBackoffMs: 300000, maxConsecutiveErrors: 5,
    jitterMs: 1000, maxSnapshotAgeMs: 120000,
  });
  assert.throws(() => cfg({ version: 2 }), /version_unsupported/);
  assert.throws(() => cfg({ mode: "disabled" }), /disabled_but_enabled/);
  assert.throws(() => cfg({ agentToken: "raw-secret" }), /unknown_field/);
  assert.throws(() => cfg({ shadow: { intervalMs: 10 } }), /shadow_invalid/);
  assert.throws(() => cfg({ shadow: { intervalMs: 5000, maxBackoffMs: 1000 } }), /shadow_invalid/);
  assert.throws(() => cfg({ shadow: { bogus: 1 } }), /unknown_field/);
  assert.equal(cfg({ shadow: { maxConsecutiveErrors: 3 } }).shadow.maxConsecutiveErrors, 3);
  assert.throws(() => cfg({ shadow: { senderAgentIds: [] } }), /shadow_sender_scope_required/);
  assert.throws(() => cfg({ shadow: { senderAgentIds: [SENDER, SENDER] } }), /shadow_sender_scope_invalid/);
});

test("disabled entrypoint makes no network call in any command", async () => {
  const { dir, path } = tempConfig();
  const lines = [];
  try {
    for (const command of ["check-config", "run-once", "run"]) {
      assert.equal(await main([command, "--config", path],
        { env, fetchImpl: noFetch, log: (f) => lines.push(f) }), 0, command);
    }
    assert.ok(lines.every((l) => l.state === "disabled"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check-config requires explicit version and mode, prints no secret", async () => {
  const { dir, path, write } = tempConfig();
  const lines = [];
  const log = (f) => lines.push(metadataLine(f));
  try {
    write({ version: undefined, mode: "shadow", enabled: true });
    assert.equal(await main(["check-config", "--config", path], { env, fetchImpl: noFetch, log }), 1);
    write({ mode: undefined, enabled: true });
    assert.equal(await main(["check-config", "--config", path], { env, fetchImpl: noFetch, log }), 1);
    write({ mode: "shadow", enabled: true });
    assert.equal(await main(["check-config", "--config", path], { env, fetchImpl: noFetch, log }), 0);
    assert.equal(lines.join("\n").includes("secret-value"), false);
    assert.equal(lines.join("\n").includes(dir), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("shadow client allowlist blocks every write endpoint before fetch", async () => {
  let fetches = 0;
  const client = new RelayClient(cfg(), { env, fetchImpl: async () => { fetches += 1; } });
  for (const call of [
    () => client.claimOne(), () => client.ack("b", []), () => client.renew("b"),
    () => client.requestAdmission("d", "a", {}), () => client.lookupAdmission("d", "a", "c"),
    () => client.submitEvidence("d", "a", {}),
  ]) {
    await assert.rejects(call(), /endpoint_not_allowed_for_mode/);
  }
  assert.equal(fetches, 0);
  // Endpoint matrix, including the forbidden legacy GET /queue.
  assert.equal(endpointAllowedForMode("shadow", "GET", "/health"), true);
  assert.equal(endpointAllowedForMode("shadow", "GET", "/queue/shadow-summary"), false);
  assert.equal(endpointAllowedForMode("shadow", "GET", `/queue/shadow-summary?senderId=${SENDER}`, cfg()), true);
  assert.equal(endpointAllowedForMode("shadow", "GET", `/queue/shadow-summary?senderId=${AGENT}`, cfg()), false);
  assert.equal(endpointAllowedForMode("shadow", "GET", "/queue"), false);
  assert.equal(endpointAllowedForMode("shadow", "GET", "/queue?status=pending"), false);
  assert.equal(endpointAllowedForMode("shadow", "GET", "/queue/shadow-summary?x=1"), false);
  assert.equal(endpointAllowedForMode("disabled", "GET", "/health"), false);
  assert.equal(endpointAllowedForMode("single_route", "GET", "/queue"), false);
  assert.equal(endpointAllowedForMode("single_route", "GET", "/queue/shadow-summary"), false);
  assert.equal(endpointAllowedForMode("single_route", "POST", "/queue/claim"), true);
  assert.equal(endpointAllowedForMode("single_route", "GET", "/deliveries/abc-123"), true);
  assert.equal(endpointAllowedForMode("single_route", "GET", "/deliveries/abc-123?x=1"), false);
  assert.equal(endpointAllowedForMode("shadow", "GET", "/deliveries/abc-123"), false);
});

test("shadow loop: auth error and redirect never reach a write endpoint", async () => {
  for (const summaryResponse of [
    () => new Response(JSON.stringify({ code: "UNAUTHORIZED" }), { status: 401 }),
    () => new Response("{}", { status: 307, headers: { location: "/queue/claim" } }),
  ]) {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push(`${opts.method} ${new URL(url).pathname}`);
      assert.equal(opts.redirect, "error");
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", database: "ok" }), { status: 200 });
      }
      return summaryResponse();
    };
    const c = cfg({ shadow: { intervalMs: 1000, jitterMs: 0, maxConsecutiveErrors: 2 } });
    const result = await runShadowLoop({
      loadConfig: () => c, env, fetchImpl, sleep: async () => {}, random: () => 0,
    });
    assert.deepEqual(result, { state: "held", code: "shadow_error_limit", observations: 2, consecutiveErrors: 2 });
    assert.deepEqual(calls, [
      "GET /health", "GET /queue/shadow-summary",
      "GET /health", "GET /queue/shadow-summary",
    ]);
  }
});

test("shadow loop stops at safe boundary when config turns off or mode switches", async () => {
  for (const next of [{ enabled: false, mode: "shadow" }, { enabled: true, mode: "single_route" }]) {
    const seq = [cfg(), cfg(), cfg(next)];
    let i = 0;
    let observed = 0;
    const result = await runShadowLoop({
      loadConfig: () => seq[Math.min(i++, seq.length - 1)],
      observe: async () => { observed += 1; return { state: "shadow_ok", pendingObserved: 0 }; },
      sleep: async () => {}, random: () => 0,
    });
    assert.equal(observed, 2);
    assert.equal(result.state, next.mode === "single_route" ? "held" : "disabled");
    if (next.mode === "single_route") assert.equal(result.code, "mode_changed");
  }
});

test("shadow loop stops if config identity changes mid-run", async () => {
  const seq = [cfg(), cfg({ registrationId: "66666666-6666-4666-8666-666666666666" })];
  let i = 0;
  let observed = 0;
  const result = await runShadowLoop({
    loadConfig: () => seq[Math.min(i++, seq.length - 1)],
    observe: async () => { observed += 1; return { state: "shadow_ok", pendingObserved: 0 }; },
    sleep: async () => {}, random: () => 0,
  });
  assert.equal(observed, 1);
  assert.deepEqual(result, { state: "held", code: "identity_changed", observations: 1 });
});

test("shadow loop backoff, error limit and reset on success", async () => {
  const shadow = { intervalMs: 1000, maxBackoffMs: 4000, jitterMs: 0, maxConsecutiveErrors: 3 };
  assert.equal(shadowDelayMs(shadow, 0, () => 0), 1000);
  assert.equal(shadowDelayMs(shadow, 1, () => 0), 1000);
  assert.equal(shadowDelayMs(shadow, 2, () => 0), 2000);
  assert.equal(shadowDelayMs(shadow, 9, () => 0), 4000);
  const delays = [];
  const outcomes = [
    { state: "held", code: "relay_unavailable" },
    { state: "shadow_ok", pendingObserved: 0 },
    { state: "held", code: "relay_unavailable" },
    { state: "held", code: "relay_unavailable" },
    { state: "held", code: "relay_unavailable" },
  ];
  const result = await runShadowLoop({
    loadConfig: () => cfg({ shadow }),
    observe: async () => outcomes.shift(),
    sleep: async (ms) => { delays.push(ms); }, random: () => 0,
  });
  assert.equal(result.code, "shadow_error_limit");
  assert.deepEqual(delays, [1000, 1000, 1000, 2000]);
});

test("run-once shadow validates summary; stale/malformed holds", async () => {
  const { dir, path, write } = tempConfig({ mode: "shadow", enabled: true });
  try {
    const okFetch = async (url) => new Response(JSON.stringify(
      url.endsWith("/health") ? { status: "ok", database: "ok" } : summary()), { status: 200 });
    assert.equal(await main(["run-once", "--config", path], { env, fetchImpl: okFetch, log: () => {} }), 0);
    for (const bad of [
      { version: 2, snapshotAt: new Date().toISOString(), counts: { pending: 0, claimed: 0, deadLetter: 0 } },
      { version: 1, snapshotAt: "2020-01-01T00:00:00.000Z", counts: { pending: 0, claimed: 0, deadLetter: 0 } },
      { version: 1, snapshotAt: new Date().toISOString(), counts: { pending: -1, claimed: 0, deadLetter: 0 } },
      { version: 1, snapshotAt: new Date().toISOString(), counts: { pending: 0, claimed: 0 } },
    ]) {
      const fetchImpl = async (url) => new Response(JSON.stringify(
        url.endsWith("/health") ? { status: "ok", database: "ok" } : bad), { status: 200 });
      assert.equal(await main(["run-once", "--config", path], { env, fetchImpl, log: () => {} }), 1);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("single_route without composition object holds pre-claim, no network", async () => {
  const { dir, path } = tempConfig({ mode: "single_route", enabled: true });
  const lines = [];
  try {
    for (const command of ["run", "run-once"]) {
      assert.equal(await main([command, "--config", path],
        { env, fetchImpl: noFetch, log: (f) => lines.push(f) }), 1, command);
      assert.equal(lines.at(-1).code, "composition_config_missing");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("instance lock: same registration refused, other registration allowed", () => {
  const dir = mkdtempSync(join(tmpdir(), "daemon-lock-"));
  try {
    const first = acquireInstanceLock(cfg(), dir);
    assert.throws(() => acquireInstanceLock(cfg(), dir), /daemon_already_running/);
    const other = acquireInstanceLock(
      cfg({ registrationId: "66666666-6666-4666-8666-666666666666" }), dir);
    other.release();
    first.release();
    acquireInstanceLock(cfg(), dir).release();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two processes, same registration: second refused, first stops on SIGTERM", async () => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/health"
      ? { status: "ok", database: "ok" } : summary()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { dir, path } = tempConfig({
    mode: "shadow", enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    shadow: { intervalMs: 1000, jitterMs: 0 },
  });
  const entry = new URL("../../src/entrypoint.mjs", import.meta.url).pathname;
  const spawnDaemon = (command) => spawn(process.execPath,
    [entry, command, "--config", path], { env: { ...process.env, ...env } });
  const collect = (child) => {
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, out })));
  };
  const first = spawnDaemon("run");
  const firstDone = collect(first);
  try {
    const deadline = Date.now() + 8000;
    while (hits.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepEqual(hits.slice(0, 2), ["GET /health", `GET /queue/shadow-summary?senderId=${SENDER}`]);
    const hitsBefore = hits.length;
    const second = await collect(spawnDaemon("run-once"));
    assert.equal(second.code, 1);
    assert.match(second.out, /daemon_already_running/);
    assert.equal(second.out.includes("secret-value"), false);
    assert.equal(second.out.includes(dir), false);
    assert.ok(hits.length <= hitsBefore + 2, "second process made no observation of its own");
    first.kill("SIGTERM");
    const done = await firstDone;
    assert.equal(done.code, 0, done.out);
    assert.equal(done.out.includes("secret-value"), false);
    // Lock released on clean stop: a fresh run-once succeeds.
    const third = await collect(spawnDaemon("run-once"));
    assert.equal(third.code, 0, third.out);
  } finally {
    first.kill("SIGKILL");
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("metadata log drops secret, payload, path and URL fields", () => {
  const line = metadataLine({
    event: "shadow_observation", state: "shadow_ok", mode: "shadow",
    registrationId: REG, pending: 2,
    token: "agent-secret-value", payload: "hello customer",
    path: "/home/operator/secret/config.json", url: "https://relay.example.test",
    code: "not a token!", entryId: "not-a-uuid",
  });
  for (const leaked of ["secret-value", "hello customer", "/home/", "relay.example", "not-a-uuid"]) {
    assert.equal(line.includes(leaked), false, leaked);
  }
  assert.deepEqual(Object.keys(JSON.parse(line)).sort(),
    ["event", "mode", "pending", "registrationId", "state", "ts"]);
});
