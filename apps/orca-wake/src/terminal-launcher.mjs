// Terminal launcher (ADR-0021): open exactly one Orca terminal in the
// exact configured worktree running the trusted local launcher
// `codex-tk N`, where N is a validated positive integer from Pool.
//
// Security: Orca is spawned with an argv array (no shell). The only
// command string ever built is `${codexTkBin} ${N}` from the trusted
// local config value and the validated integer — never arbitrary shell
// text from an API response. Receipts are validated fail-closed.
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
     * Create one terminal in the exact worktree running `codex-tk N`.
     * N must already be a validated positive integer. Returns
     * { handle } from the validated receipt. Throws LaunchError on any
     * failure — callers must not record a wake success.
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
      const command = `${bin} ${launcherProfile}`;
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
     * List terminal handles currently in the exact worktree.
     * Used for exit detection and restart reconcile. Returns string[].
     */
    async listHandles() {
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
      const handles = [];
      for (const terminal of terminals) {
        const handle =
          terminal?.handle ?? terminal?.address ?? terminal?.terminalHandle ?? terminal?.id;
        if (typeof handle === 'string' && HANDLE_PATTERN.test(handle)) {
          handles.push(handle);
        }
      }
      return handles;
    },
  };
}
