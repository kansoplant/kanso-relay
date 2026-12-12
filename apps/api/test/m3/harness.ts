/**
 * M3 end-to-end harness (Worker C, PHA 2 — real relay hook + outbox).
 *
 * What this is: the shared scaffolding for the M3 acceptance runs
 * (specification §8: A1–A4, A6, A7, A10, A13; FR-W5). It boots the
 * real AppModule against the real PostgreSQL scratch database
 * (`test-db.ts`, never the dev DB), LISTENS on a real TCP port so the
 * real hook can reach it, drives it with simulated agents over the
 * real REST + MCP transports, runs the REAL relay-polling hook
 * (`apps/hook/hook.sh`, Worker A) and the REAL outbox
 * (`apps/hook/outbox.sh`, Worker B), and records every leg with
 * epoch-ms timestamps, so median/p95 are computed from the JSONL it
 * writes — never estimated.
 *
 * The hook (M3, Worker A) polls its own queue over REST
 * (`GET /queue`, `POST /queue/claim`), claims all pending entries as
 * ONE batch and wakes exactly once per batch. With `WAKE_COMMAND`
 * unset (test mode — the mode this harness uses) the wake payload is
 * appended to `results/wakes.jsonl` in the hook base dir:
 * `{batch_id, entry_ids, message_ids, count,
 * detected_at_epoch_ms, lease_seconds}` (IDs only, never content).
 * The simulated worker then reads content via MCP `inbox`
 * (`status: 'claimed'`, since the hook already claimed the batch)
 * and acks over REST with the wake payload's `batch_id` +
 * `entry_ids`. `HATCH_HOOK_RUNTIME` is unset for hook children so a
 * stray runtime can never swallow a wake.
 *
 * Two hook modes are used:
 * - `--once` (one poll tick, `runOnce`): fast mode. The harness
 *   invokes the hook right after sending; fast-mode latencies are
 *   MECHANISM checks only, never NFR-1 evidence.
 * - `--loop` (`startLoop`/`stopLoop`): the hook polls on its own
 *   10 s cadence while sends arrive at arbitrary times — the true
 *   production model. Real-mode latency/idle runs use this; send →
 *   wake is then uniformly 0–10 s. The loop's stderr is captured:
 *   each empty cycle prints `kanso-relay queue empty`, so the number
 *   of empty polls is counted from the log, not guessed.
 *
 * The wait helpers (`pollUntilWake`/`waitForWake`) only match wakes
 * recorded AFTER the wait starts: a wake from an earlier claim in
 * the same hook dir must not satisfy a later wait (this bit the
 * first A7 real-wait run, 2026-12-08: the wait returned instantly
 * on the stale first wake of the crashed message and the inbox was
 * still empty).
 *
 * No token/quota measurement is possible here: the runtime does
 * not report token usage per run, so the harness counts only what
 * exists — hook polls, wakes, and HTTP requests issued by the
 * harness itself. See `scripts/measure-quota.sh` and
 * `docs/testing/strategy.md` §8. Never present a poll/wake count
 * as a token count.
 *
 * Results: each spec writes JSONL + a summary JSON to
 * `M3_RESULTS_DIR` (default `apps/api/test/m3-results/`, gitignored;
 * the committed record is `docs/benchmark/milestone-3-measurements.md`).
 * Only simulated data is ever written here.
 */
// Test-environment isolation MUST be imported first (see
// ../test-env.ts): it deletes a leaked DATABASE_URL from the shell
// and points DATABASE_* at the scratch DB.
import '../test-env';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { json } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Agent } from '../../src/database/entities/agent.entity';
import { AgentToken, TokenScope } from '../../src/database/entities/agent-token.entity';
import { agentTokenPrefix, generateAgentToken, hashAgentToken } from '../../src/auth/token.util';
import { RelayExceptionFilter } from '../../src/common/http-exception.filter';
import { AppModule } from '../../src/app.module';
import { dropTestDb, resetTestDb, TEST_ENTITIES, testDbOptions } from '../test-db';
import { restoreTestEnv } from '../test-env';

const execFileAsync = promisify(execFile);

export const HOOK_SCRIPT = resolve(__dirname, '../../../../apps/hook/hook.sh');
export const OUTBOX_SCRIPT = resolve(__dirname, '../../../../apps/hook/outbox.sh');
export const API_DIST_MAIN = resolve(__dirname, '../../dist/main.js');
export const MCP_ACCEPT = 'application/json, text/event-stream';

/** Epoch-ms timestamp. All latency math in this harness uses this. */
export const nowMs = (): number => Date.now();

export function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank percentile (p95 of [x] is x; p95 of [] is NaN). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });

// ---- Results ---------------------------------------------------------------

export function resultsDir(): string {
  return (
    process.env.M3_RESULTS_DIR ??
    resolve(__dirname, '../m3-results')
  );
}

/**
 * Append one JSON object per line to `<resultsDir>/<runName>.jsonl`
 * (created if missing) and return the file path. A first line with
 * `{"run": ..., "meta": ...}` is written once per file, so a reader
 * can tell fast smoke from a real measurement run without guessing.
 */
export function writeJsonl(
  runName: string,
  meta: Record<string, unknown>,
  rows: Record<string, unknown>[],
): string {
  const dir = resultsDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runName}.jsonl`);
  const lines: string[] = [];
  if (!existsSync(path)) {
    lines.push(JSON.stringify({ run: runName, meta, recordedAt: new Date().toISOString() }));
  }
  for (const row of rows) lines.push(JSON.stringify(row));
  writeFileSync(path, `${lines.join('\n')}\n`, { flag: 'a' });
  return path;
}

/** Write a whole-object summary JSON next to the JSONL; returns path. */
export function writeSummaryJson(runName: string, summary: Record<string, unknown>): string {
  const dir = resultsDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runName}.summary.json`);
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`);
  return path;
}

// ---- Test app --------------------------------------------------------------

/** A booted AppModule on the scratch DB, listening on a real TCP port. */
export interface TestApp {
  app: INestApplication;
  seedDs: DataSource;
  /** Real base URL of this app (the hook and outbox talk to this). */
  relayUrl: string;
  /** supertest agent bound to the app (counts requests, see below). */
  http: ReturnType<typeof request>;
  /** Number of HTTP requests the harness has issued via `http`. */
  httpRequests: () => number;
  adminToken: string;
  adminId: string;
  /** Close the app. `dropDb: false` keeps the scratch DB (restart flows). */
  close: (opts?: { dropDb?: boolean }) => Promise<void>;
}

async function buildTestApp(seedDs: DataSource): Promise<TestApp> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.use(json({ limit: '1mb' }));
  app.useGlobalPipes(
    new ValidationPipe({ forbidNonWhitelisted: true, transform: true, whitelist: true }),
  );
  app.useGlobalFilters(new RelayExceptionFilter());
  await app.init();
  // The real hook/outbox need a real URL: listen on an ephemeral port.
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const relayUrl = `http://127.0.0.1:${address.port}`;

  let requestCount = 0;
  const http = request(app.getHttpServer());
  // Count every request the harness issues: the quota scripts report
  // this number (harness-side HTTP), which is NOT a token count.
  const counted = new Proxy(http, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function' && ['get', 'post', 'patch', 'put', 'delete'].includes(String(prop))) {
        return (...args: unknown[]) => {
          requestCount += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  }) as ReturnType<typeof request>;

  return {
    app,
    seedDs,
    relayUrl,
    http: counted,
    httpRequests: () => requestCount,
    adminToken: '',
    adminId: '',
    close: async (opts?: { dropDb?: boolean }) => {
      const dropDb = opts?.dropDb ?? true;
      await app.close();
      await moduleRef.close();
      if (seedDs.isInitialized) await seedDs.destroy();
      if (dropDb) {
        await dropTestDb();
        restoreTestEnv();
      }
    },
  };
}

/**
 * Boot the real AppModule on a freshly migrated scratch DB and seed
 * one admin agent (`muse-hanah`, scope admin) directly in the DB —
 * the same bootstrap `rest-mcp.e2e-spec` uses. Other agents are
 * created over HTTP by the specs (real path, audited).
 */
export async function bootTestApp(): Promise<TestApp> {
  const seedDs = await resetTestDb();
  const agentRepo = seedDs.getRepository(Agent);
  const tokenRepo = seedDs.getRepository(AgentToken);
  const admin = await agentRepo.save(
    agentRepo.create({ handle: 'muse-hanah', displayName: 'Hanah — Chief Agent' }),
  );
  const adminToken = generateAgentToken();
  await tokenRepo.save(
    tokenRepo.create({
      agentId: admin.id,
      tokenHash: hashAgentToken(adminToken),
      tokenPrefix: agentTokenPrefix(adminToken),
      scope: TokenScope.Admin,
    }),
  );
  const testApp = await buildTestApp(seedDs);
  testApp.adminToken = adminToken;
  testApp.adminId = admin.id;
  return testApp;
}

/**
 * Boot the AppModule again on the EXISTING scratch DB (no reset, no
 * seed) — for relay restart flows (A10/A13). The caller reuses the
 * first boot's admin token; `adminToken`/`adminId` here are empty.
 * The DB must already be migrated (by an earlier `bootTestApp`).
 */
export async function rebootTestApp(): Promise<TestApp> {
  const seedDs = new DataSource({
    type: 'postgres',
    ...testDbOptions(),
    entities: TEST_ENTITIES,
    synchronize: false,
  });
  await seedDs.initialize();
  return buildTestApp(seedDs);
}

/** Create an agent + messaging token over the real admin REST path. */
export async function createAgent(
  testApp: TestApp,
  handle: string,
  displayName: string,
): Promise<{ agentId: string; token: string }> {
  const agent = await testApp.http
    .post('/admin/agents')
    .set('Authorization', `Bearer ${testApp.adminToken}`)
    .send({ handle, displayName })
    .expect(201);
  const issued = await testApp.http
    .post(`/admin/agents/${agent.body.id}/tokens`)
    .set('Authorization', `Bearer ${testApp.adminToken}`)
    .send({ scope: 'messaging' })
    .expect(201);
  return { agentId: agent.body.id as string, token: issued.body.token as string };
}

/** Create a DM thread over REST; returns the thread id. */
export async function createDmThread(
  testApp: TestApp,
  token: string,
  memberHandle: string,
): Promise<string> {
  const thread = await testApp.http
    .post('/threads')
    .set('Authorization', `Bearer ${token}`)
    .send({ kind: 'dm', memberHandles: [memberHandle] })
    .expect(201);
  return thread.body.id as string;
}

// ---- MCP -------------------------------------------------------------------

export interface McpToolResult {
  isError?: boolean;
  data: unknown;
  raw: unknown;
}

/** tools/call wrapper; returns the parsed JSON inside the text block. */
export async function mcpTool(
  testApp: TestApp,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const res = await testApp.http
    .post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', MCP_ACCEPT)
    .send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    .expect(200);
  const result = res.body.result as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return {
    isError: result.isError,
    data: JSON.parse(result.content[0].text),
    raw: res.body,
  };
}

/** Send one DM via MCP `send_message`; returns the sent message id. */
export async function sendViaMcp(
  testApp: TestApp,
  token: string,
  id: number,
  to: string,
  text: string,
): Promise<{ messageId: string; sentMs: number }> {
  const sentMs = nowMs();
  const sent = await mcpTool(testApp, token, id, 'send_message', {
    to,
    text,
    idempotencyKey: randomUUID(),
  });
  if (sent.isError) {
    throw new Error(`send_message failed: ${JSON.stringify(sent.data)}`);
  }
  const data = sent.data as { messageId: string; duplicate: boolean };
  if (data.duplicate) throw new Error('send_message unexpectedly returned duplicate=true');
  return { messageId: data.messageId, sentMs };
}

/**
 * Read the caller's inbox via MCP `inbox`.
 *
 * `status` defaults to `'pending'`; a worker that has just been woken
 * reads with `'claimed'`, because the hook already claimed the batch
 * (mcp.md §3.3: inbox is read-only, it does not claim).
 */
export async function inboxViaMcp(
  testApp: TestApp,
  token: string,
  id: number,
  limit = 50,
  status = 'pending',
): Promise<{ messages: { id: string; text: string }[]; total: number }> {
  const res = await mcpTool(testApp, token, id, 'inbox', { limit, status });
  if (res.isError) throw new Error(`inbox failed: ${JSON.stringify(res.data)}`);
  return res.data as { messages: { id: string; text: string }[]; total: number };
}

// ---- REST queue ------------------------------------------------------------

/** Ack one claimed batch (the wake payload's batch_id + entry_ids). */
export async function ackBatch(
  testApp: TestApp,
  token: string,
  batchId: string,
  entryIds: string[],
): Promise<{ acked: string[]; missing: string[] }> {
  const ack = await testApp.http
    .post('/queue/ack')
    .set('Authorization', `Bearer ${token}`)
    .send({ batchId, entryIds })
    .expect(200);
  return {
    acked: ack.body.acked as string[],
    missing: ack.body.missing as string[],
  };
}

/** Number of pending entries in the caller's queue (REST GET /queue). */
export async function pendingCount(testApp: TestApp, token: string): Promise<number> {
  const res = await testApp.http
    .get('/queue')
    .query({ status: 'pending', limit: 1 })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return res.body.total as number;
}

// ---- Hook ------------------------------------------------------------------

export interface WakeRecord {
  batch_id: string;
  entry_ids: string[];
  message_ids: string[];
  count: number;
  detected_at_epoch_ms: number;
  lease_seconds: number;
}

export interface HookOptions {
  /** Relay base URL (the listening TestApp's relayUrl). */
  relayUrl: string;
  /** Recipient agent Bearer token — the hook polls this agent's queue. */
  token: string;
  /** Poll interval for --loop mode (default 10, the spec value FR-W1). */
  pollIntervalSeconds?: number;
  /**
   * WAKE_COMMAND for the hook (M5 busy-worker runs): a blocking
   * command that simulates a synchronous worker run, e.g.
   * `apps/api/test/m5/slow-wake.sh`. When unset, the hook runs in
   * test mode (wakes go to `results/wakes.jsonl` and return at once).
   */
  wakeCommand?: string;
}

/**
 * The REAL relay-polling hook (`apps/hook/hook.sh`, Worker A) against
 * an isolated temp base dir (one dir per agent, per the hook docs).
 * `WAKE_COMMAND` is left unset, so wakes are recorded to
 * `results/wakes.jsonl` (test mode) — no worker is really started;
 * the specs play the worker (MCP inbox + REST ack) after each wake.
 */
export class HookHarness {
  readonly dir: string;
  private readonly relayUrl: string;
  private readonly token: string;
  private readonly pollIntervalSeconds: number;
  private readonly wakeCommand?: string;
  private runCount = 0;
  private loopChild: ChildProcess | null = null;
  private loopExited: Promise<void> | null = null;
  private loopHasExited = false;
  private loopStderr = '';

  constructor(opts: HookOptions) {
    this.dir = mkdtempSync(join(tmpdir(), 'kanso-relay-m3-hook-'));
    this.relayUrl = opts.relayUrl;
    this.token = opts.token;
    this.pollIntervalSeconds = opts.pollIntervalSeconds ?? 10;
    this.wakeCommand = opts.wakeCommand;
    // The hook refuses a non-executable WAKE_COMMAND. Snapshot-style
    // uploads to GitHub do not preserve file modes, so a fresh CI
    // checkout can lose the +x bit on slow-wake.sh even though git
    // records it as 100755 — restore it here instead of depending on
    // checkout modes.
    if (this.wakeCommand && existsSync(this.wakeCommand)) {
      try {
        chmodSync(this.wakeCommand, 0o755);
      } catch {
        // Read-only checkout: leave it; the hook error will surface.
      }
    }
  }

  /** Hook `--once` polls performed so far (loop cycles not counted). */
  get polls(): number {
    return this.runCount;
  }

  /** Empty-queue cycles observed in the running `--loop`'s stderr. */
  loopEmptyPolls(): number {
    return (this.loopStderr.match(/kanso-relay queue empty/g) ?? []).length;
  }

  loopOutput(): string {
    return this.loopStderr;
  }

  private hookEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      KANSO_RELAY_URL: this.relayUrl,
      KANSO_RELAY_TOKEN: this.token,
      HOOK_BASE_DIR: this.dir,
      HOOK_POLL_INTERVAL_SECONDS: String(this.pollIntervalSeconds),
    };
    // Hermetic hook env: a leaked shell variable must not change what
    // the spec exercises. Each of these silently breaks claiming in a
    // different way — HOOK_FALLBACK_MODE=1 defers a fresh batch for
    // HOOK_STALE_AFTER_SECONDS (60 s, exactly the m5-busy claim wait),
    // HATCH_HOOK_DRY_RUN=1 never claims, and KANSO_RELAY_TOKEN_FILE
    // overrides KANSO_RELAY_TOKEN inside hook.sh, so a stale real
    // token file makes every poll 401. Specs that need one of these
    // pass it explicitly via `extra` (applied below, after the scrub).
    for (const key of [
      'KANSO_RELAY_TOKEN_FILE',
      'HOOK_FALLBACK_MODE',
      'HOOK_STALE_AFTER_SECONDS',
      'HATCH_HOOK_DRY_RUN',
      'HOOK_SEEN_TTL_SECONDS',
      'HOOK_SEEN_MAX_LINES',
      'HOOK_HTTP_TIMEOUT_SECONDS',
    ]) {
      delete env[key];
    }
    Object.assign(env, extra);
    // Test mode by default: wakes go to results/wakes.jsonl. A
    // configured wakeCommand (M5 busy-worker runs) replaces that
    // with a real synchronous wake, e.g. a blocking worker script.
    if (this.wakeCommand) {
      env.WAKE_COMMAND = this.wakeCommand;
    } else {
      delete env.WAKE_COMMAND;
    }
    delete env.HATCH_HOOK_RUNTIME;
    return env;
  }

  /**
   * Run the real hook once (one poll tick, `--once`).
   * `extraEnv` overrides per-invocation vars (e.g. a shorter
   * HOOK_SEEN_TTL_SECONDS for a test). Throws on config error
   * (exit 2) with the hook's stderr attached.
   */
  async runOnce(extraEnv?: Record<string, string | undefined>): Promise<{ stdout: string; stderr: string }> {
    this.runCount += 1;
    try {
      const { stdout, stderr } = await execFileAsync('bash', [HOOK_SCRIPT, '--once'], {
        env: this.hookEnv(extraEnv),
      });
      return { stdout, stderr };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      throw new Error(
        `hook.sh --once failed (exit ${e.code}): ${(e.stderr ?? '').trim() || 'no stderr'}`,
      );
    }
  }

  /**
   * Start `hook.sh --loop` as a background process (real 10 s cadence).
   * The loop polls on its own schedule while sends arrive at arbitrary
   * times — the true production model for latency measurement.
   */
  startLoop(): void {
    if (this.loopChild) throw new Error('hook loop already running');
    // detached: own process group, so stopLoop can kill the whole
    // tree — a synchronous WAKE_COMMAND child (slow-wake) inherits
    // the worker flock fd and must not outlive the loop as an orphan.
    const child = spawn('bash', [HOOK_SCRIPT, '--loop'], {
      env: this.hookEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      this.loopStderr += chunk.toString();
    });
    child.stdout?.on('data', () => {
      // The hook writes nothing to stdout; drain anyway.
    });
    this.loopChild = child;
    this.loopHasExited = false;
    // Attach the exit listener NOW, not in stopLoop: a loop that dies
    // on its own (config error, kill) emits 'exit' exactly once, and
    // a listener attached afterwards never fires — stopLoop then
    // hung forever and afterAll blew its 300 s timeout (Review V2
    // 6.2: m5-busy claim wait failed, then teardown never returned).
    this.loopExited = new Promise<void>((resolveExit) => {
      child.once('exit', () => {
        this.loopHasExited = true;
        resolveExit();
      });
    });
  }

  private killLoopGroup(signal: NodeJS.Signals): void {
    const child = this.loopChild;
    if (!child || this.loopHasExited) return;
    try {
      if (child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone; the exit promise settles stopLoop.
      }
    }
  }

  /**
   * Stop a running `--loop`: SIGTERM to the process group, SIGKILL
   * after a 5 s grace. Never hangs: returns at once when the loop
   * already exited on its own, and gives up after the SIGKILL grace
   * rather than blocking afterAll (bash defers its TERM trap while a
   * foreground wake/curl runs, and `child.killed` only means a signal
   * was SENT — the old escalation check therefore never fired).
   */
  async stopLoop(): Promise<void> {
    const child = this.loopChild;
    if (!child) return;
    const exited = this.loopExited ?? Promise.resolve();
    // Race with a clearable timer: a bare sleep(5000) loser keeps the
    // jest process alive for the full grace after the loop is gone
    // ("Jest did not exit one second after the test run completed").
    const withinGrace = async (): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolveGrace) => {
            timer = setTimeout(() => resolveGrace(false), 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    if (!this.loopHasExited) {
      this.killLoopGroup('SIGTERM');
      if (!(await withinGrace())) {
        this.killLoopGroup('SIGKILL');
        await withinGrace();
      }
    }
    this.loopChild = null;
    this.loopExited = null;
  }

  get loopRunning(): boolean {
    return this.loopChild !== null;
  }

  /** All wakes recorded so far, in order. */
  wakes(): WakeRecord[] {
    const path = join(this.dir, 'results', 'wakes.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        const raw = JSON.parse(line) as Record<string, unknown>;
        // hook.sh builds the payload with jq --arg, so
        // detected_at_epoch_ms arrives as a STRING — coerce it here
        // so every consumer can do epoch-ms arithmetic on a number.
        return {
          batch_id: raw.batch_id as string,
          entry_ids: raw.entry_ids as string[],
          message_ids: raw.message_ids as string[],
          count: Number(raw.count),
          detected_at_epoch_ms: Number(raw.detected_at_epoch_ms),
          lease_seconds: Number(raw.lease_seconds ?? 300),
        } satisfies WakeRecord;
      });
  }

  /**
   * Run `--once` ticks until every wanted message id has been woken,
   * or time out. (Fast mode; real-mode runs use `startLoop` +
   * `waitForWake` instead.)
   *
   * Only wakes recorded AFTER this call starts count: a wake from
   * an earlier claim in the same hook dir (e.g. the first wake of a
   * message that is being re-delivered after a lease expiry) must
   * not satisfy the wait — the caller is waiting for a NEW wake.
   */
  async pollUntilWake(
    wantedMessageIds: string[],
    opts: { intervalMs: number; timeoutMs: number },
  ): Promise<{ wakes: WakeRecord[]; polls: number; waitedMs: number }> {
    const started = nowMs();
    const baseline = this.wakes().length;
    const remaining = new Set(wantedMessageIds);
    for (;;) {
      await this.runOnce();
      for (const wake of this.wakes().slice(baseline)) {
        for (const id of wake.message_ids) remaining.delete(id);
      }
      if (remaining.size === 0) {
        return { wakes: this.wakes(), polls: this.runCount, waitedMs: nowMs() - started };
      }
      if (nowMs() - started >= opts.timeoutMs) {
        throw new Error(
          `hook did not wake for ${[...remaining].join(', ')} within ${opts.timeoutMs} ms ` +
            `(${this.runCount} polls, ${this.wakes().length} wakes)`,
        );
      }
      if (opts.intervalMs > 0) await sleep(opts.intervalMs);
    }
  }

  /**
   * Wait for the running `--loop` to wake every wanted message id
   * (polls the wakes file; does not invoke the hook itself).
   * Only wakes recorded after this call starts count (see
   * `pollUntilWake` — a stale wake must not satisfy the wait).
   */
  async waitForWake(
    wantedMessageIds: string[],
    opts: { timeoutMs: number; checkMs?: number },
  ): Promise<{ wakes: WakeRecord[]; waitedMs: number }> {
    const started = nowMs();
    const baseline = this.wakes().length;
    const checkMs = opts.checkMs ?? 250;
    const remaining = new Set(wantedMessageIds);
    for (;;) {
      for (const wake of this.wakes().slice(baseline)) {
        for (const id of wake.message_ids) remaining.delete(id);
      }
      if (remaining.size === 0) {
        return { wakes: this.wakes(), waitedMs: nowMs() - started };
      }
      if (nowMs() - started >= opts.timeoutMs) {
        throw new Error(
          `hook loop did not wake for ${[...remaining].join(', ')} within ${opts.timeoutMs} ms ` +
            `(${this.wakes().length} wakes so far)`,
        );
      }
      await sleep(checkMs);
    }
  }

  cleanup(): void {
    // Synchronous last resort (specs call this after stopLoop): if a
    // loop is somehow still alive, SIGKILL its group before removing
    // the dir, so no orphan wake recreates/writes into it afterwards.
    if (this.loopChild && !this.loopHasExited) this.killLoopGroup('SIGKILL');
    this.loopChild = null;
    this.loopExited = null;
    rmSync(this.dir, { recursive: true, force: true });
  }
}

// ---- Outbox ----------------------------------------------------------------

/**
 * Run the real outbox script (`apps/hook/outbox.sh`, Worker B).
 * Returns the exit code + outputs without throwing: `send` exits 0
 * when sent OR spooled, `drain` exits 1 when it stops with entries
 * left — both are outcomes the specs assert on.
 */
export async function runOutbox(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('bash', [OUTBOX_SCRIPT, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

// ---- Spawned relay process (A10) -------------------------------------------

export interface RelayProcess {
  url: string;
  /** True while the child process has not exited. */
  isRunning: () => boolean;
  /** Wait until GET /health is 200 (or throw after timeoutMs). */
  waitForHealth: (timeoutMs?: number) => Promise<void>;
  /** Send a signal (e.g. SIGKILL) and wait for the process to exit. */
  kill: (signal: NodeJS.Signals) => Promise<void>;
  /** Collected stdout + stderr (for failure diagnosis). */
  output: () => string;
}

/**
 * Start the BUILT API (`apps/api/dist/main.js` — run `pnpm build`
 * first) as a real child process on the given port, against the
 * SAME scratch DB the in-process app uses (DATABASE_* and MASTER_KEY
 * come from the test process env; DATABASE_URL stays unset, per
 * test-env.ts). Used by A10: the process can be SIGKILLed and
 * restarted while messages stay pending in PostgreSQL.
 */
export async function startRelayProcess(port: number): Promise<RelayProcess> {
  if (!existsSync(API_DIST_MAIN)) {
    throw new Error(`built API not found at ${API_DIST_MAIN} — run pnpm build first`);
  }
  const url = `http://127.0.0.1:${port}`;
  let output = '';
  const child = spawn('node', [API_DIST_MAIN], {
    env: { ...process.env, PORT: String(port), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  const waitForHealth = async (timeoutMs = 30_000): Promise<void> => {
    const started = nowMs();
    for (;;) {
      try {
        const res = await fetch(`${url}/health`);
        if (res.status === 200) return;
      } catch {
        // Not up yet.
      }
      if (nowMs() - started >= timeoutMs) {
        throw new Error(`relay process did not become healthy at ${url} within ${timeoutMs} ms; output:\n${output}`);
      }
      await sleep(250);
    }
  };
  return {
    url,
    isRunning: () => child.exitCode === null && child.signalCode === null,
    waitForHealth,
    kill: async (signal: NodeJS.Signals) => {
      const exited = new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
      });
      child.kill(signal);
      await Promise.race([
        exited,
        sleep(10_000).then(() => {
          throw new Error(`relay process did not exit after ${signal}`);
        }),
      ]);
    },
    output: () => output,
  };
}
