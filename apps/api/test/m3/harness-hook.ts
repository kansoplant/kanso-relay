import { execFile, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HOOK_SCRIPT, OUTBOX_SCRIPT, nowMs, sleep } from './harness-results';

const execFileAsync = promisify(execFile);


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
