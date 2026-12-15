import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { API_DIST_MAIN, nowMs, sleep } from './harness-results';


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
