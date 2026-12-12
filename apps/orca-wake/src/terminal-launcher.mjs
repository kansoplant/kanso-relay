// Terminal launcher (ADR-0021): open exactly one Orca terminal in the
// exact configured worktree running the trusted local launcher
// `codex-tk N`, where N is a validated positive integer from Pool.
//
// Security: Orca is spawned with an argv array (no shell). The only
// command string ever built is
// `${codexTkBin} ${N} -c check_for_update_on_startup=false` from the
// trusted local config value, the validated integer, and that one
// fixed override — never arbitrary shell or config text from an API
// response or caller. Automated terminals disable the startup update
// prompt because updates are centrally managed; the adapter never
// auto-answers an update menu. Receipts are validated fail-closed.
// This layer never closes/kills a terminal and never switches UI focus.

import { execFile } from 'node:child_process';

export class LaunchError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'LaunchError';
    this.code = code;
  }
}

// Trusted local launcher name/path: no shell metacharacters, no spaces.
const LAUNCHER_BIN_PATTERN = /^[A-Za-z0-9_.\-\\/:]+$/;
// Terminal handles are opaque IDs; bound length and charset so a
// malicious receipt cannot smuggle control characters into later argv.
const HANDLE_PATTERN = /^[A-Za-z0-9_.\-:]{1,200}$/;
const MAX_TITLE_CHARS = 80;

// Fixed, trusted override appended after the profile. Not configurable:
// no caller/API/config input may add, remove, or alter config text.
export const UPDATE_CHECK_OVERRIDE = '-c check_for_update_on_startup=false';

export function buildLaunchCommand(bin, launcherProfile) {
  return `${validateLauncherBin(bin)} ${launcherProfile} ${UPDATE_CHECK_OVERRIDE}`;
}

// Bounded terminal status vocabulary for the readiness gate. Anything
// outside these sets is 'unknown' and never treated as ready proof.
const READY_STATUSES = new Set(['tui-idle', 'agent-ready', 'idle', 'ready']);
const STARTED_STATUSES = new Set([
  'working',
  'running',
  'turn-started',
  'turn_started',
  'busy',
]);
const BLOCKED_STATUSES = new Set([
  'action-required',
  'action_required',
  'recipient_delivery_held',
  'delivery-held',
  'held',
]);

export function classifyTerminalStatus(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const status = raw.trim().toLowerCase();
  if (READY_STATUSES.has(status)) return 'ready';
  if (STARTED_STATUSES.has(status)) return 'started';
  if (BLOCKED_STATUSES.has(status)) return 'blocked';
  return 'unknown';
}

function terminalStatusOf(terminal) {
  const raw =
    terminal?.status ??
    terminal?.state ??
    terminal?.agentStatus ??
    terminal?.tuiStatus ??
    terminal?.deliveryStatus ??
    terminal?.readiness;
  return typeof raw === 'string' ? raw : null;
}

export function validateLauncherBin(bin) {
  if (typeof bin !== 'string' || !LAUNCHER_BIN_PATTERN.test(bin)) {
    throw new LaunchError(
      'invalid_launcher_bin',
      'CODEX_TK_BIN is not a trusted launcher name/path',
    );
  }
  return bin;
}

export function validateTerminalHandle(handle) {
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) {
    throw new LaunchError(
      'invalid_terminal_receipt',
      'Orca terminal receipt has no valid handle',
    );
  }
  return handle;
}

function defaultExecImpl(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { windowsHide: true, maxBuffer: 1024 * 1024, timeout: 60_000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolve({
          code: error ? error.code : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        });
      },
    );
  });
}

function parseJsonLoose(stdout) {
  const text = String(stdout ?? '').trim();
  try {
    return JSON.parse(text);
  } catch {
    const start = Math.min(
      ...['[', '{'].map((ch) => {
        const idx = text.indexOf(ch);
        return idx === -1 ? Number.POSITIVE_INFINITY : idx;
      }),
    );
    const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
    if (!Number.isFinite(start) || end <= start) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function receiptHandle(parsed) {
  const candidates = [
    parsed?.result?.terminal?.handle,
    parsed?.result?.handle,
    parsed?.terminal?.handle,
    parsed?.handle,
    parsed?.result?.terminal?.id,
    parsed?.result?.id,
    parsed?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return null;
}

/**
 * @param {object} deps
 * @param {string} deps.orcaBin native orca executable
 * @param {string} deps.workspacePath exact worktree path
 * @param {string} [deps.codexTkBin] trusted local launcher, default codex-tk
 * @param {Function} [deps.execImpl] injectable for tests
 */
export function createTerminalLauncher({
  orcaBin = 'orca',
  workspacePath,
  codexTkBin = 'codex-tk',
  execImpl = defaultExecImpl,
} = {}) {
  if (!workspacePath) {
    throw new LaunchError('workspace_not_configured', 'ORCA_WORKSPACE missing');
  }
  const bin = validateLauncherBin(codexTkBin);
  const worktreeSelector = `path:${workspacePath}`;

  async function runOrca(args) {
    let result;
    try {
      result = await execImpl(orcaBin, args);
    } catch (error) {
      throw new LaunchError(
        'orca_unavailable',
        `Orca CLI unavailable (${error?.code ?? 'spawn error'})`,
      );
    }
    return {
      code: result?.code ?? 0,
      stdout: result?.stdout ?? '',
      stderr: result?.stderr ?? '',
    };
  }

  return {
    /**
     * Create one terminal in the exact worktree running
     * `codex-tk N -c check_for_update_on_startup=false`.
     * N must already be a validated positive integer. Extra caller
     * fields (command/config/args) are ignored by construction: the
     * command is built only from the trusted bin, N, and the fixed
     * override. Returns { handle } from the validated receipt.
     * Throws LaunchError on any failure — callers must not record a
     * wake success.
     */
    async launch({ launcherProfile, title } = {}) {
      if (
        typeof launcherProfile !== 'number' ||
        !Number.isInteger(launcherProfile) ||
        launcherProfile <= 0
      ) {
        throw new LaunchError(
          'invalid_launcher_profile',
          'launcherProfile is not a positive integer',
        );
      }
      const boundedTitle = String(title ?? 'KANSO Relay agent').slice(
        0,
        MAX_TITLE_CHARS,
      );
      const command = buildLaunchCommand(bin, launcherProfile);
      const args = [
        'terminal',
        'create',
        '--worktree',
        worktreeSelector,
        '--title',
        boundedTitle,
        '--command',
        command,
        '--json',
      ];
      const { code, stdout } = await runOrca(args);
      if (code !== 0) {
        throw new LaunchError(
          'terminal_launch_failed',
          `Orca terminal create failed (exit ${code})`,
        );
      }
      const handle = validateTerminalHandle(receiptHandle(parseJsonLoose(stdout)));
      return { handle };
    },

    /**
     * List terminals currently in the exact worktree as
     * [{ handle, status }] with status the raw bounded status string
     * or null. Used for exit detection, restart reconcile, and the
     * newly-launched readiness gate.
     */
    async listTerminals() {
      const { code, stdout } = await runOrca([
        'terminal',
        'list',
        '--worktree',
        worktreeSelector,
        '--json',
      ]);
      if (code !== 0) {
        throw new LaunchError(
          'orca_list_failed',
          `Orca terminal list failed (exit ${code})`,
        );
      }
      const parsed = parseJsonLoose(stdout);
      const terminals =
        parsed?.result?.terminals ?? parsed?.terminals ?? parsed?.agents ?? parsed;
      if (!Array.isArray(terminals)) {
        throw new LaunchError(
          'invalid_terminal_list',
          'Orca terminal list has no terminal array',
        );
      }
      const rows = [];
      for (const terminal of terminals) {
        const handle =
          terminal?.handle ?? terminal?.address ?? terminal?.terminalHandle ?? terminal?.id;
        if (typeof handle === 'string' && HANDLE_PATTERN.test(handle)) {
          rows.push({ handle, status: terminalStatusOf(terminal) });
        }
      }
      return rows;
    },

    /** List terminal handles currently in the exact worktree. */
    async listHandles() {
      return (await this.listTerminals()).map((row) => row.handle);
    },

    /**
     * Readiness of one terminal: 'ready' | 'started' | 'blocked' |
     * 'unknown' | 'exited'. Unknown is never proof of readiness.
     */
    async terminalStatus(handle) {
      const rows = await this.listTerminals();
      const row = rows.find((candidate) => candidate.handle === handle);
      if (!row) return 'exited';
      return classifyTerminalStatus(row.status);
    },
  };
}
