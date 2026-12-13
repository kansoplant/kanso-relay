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
import { ALLOWED_PROFILE_NUMBERS } from './pool-client.mjs';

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
  if (!ALLOWED_PROFILE_NUMBERS.has(launcherProfile)) {
    throw new LaunchError('invalid_launcher_profile', 'launcherProfile is not Pool-authorized');
  }
  return `${validateLauncherBin(bin)} ${launcherProfile} ${UPDATE_CHECK_OVERRIDE}`;
}

// Bounded readiness vocabulary for the `worktree ps --agent-wait`
// envelope. Anything outside these sets is 'unknown' and never
// treated as ready proof. Blocked comes only from agents[].agentWait
// (observed: agent-update-prompt, action-required); ready/started
// come only from bounded agents[].state / agents[].programStatus.state
// (live Orca reports programStatus as an object {state, observedAt};
// a bare string is tolerated). 'done' is ready only with a live PTY
// and no agentWait — a finished program on a dead PTY is not ready.
const READY_STATUSES = new Set(['tui-idle', 'agent-ready', 'idle', 'ready']);
const STARTED_STATUSES = new Set([
  'working',
  'running',
  'turn-started',
  'turn_started',
  'busy',
]);
const BLOCKED_AGENT_WAITS = new Set([
  'agent-update-prompt',
  'action-required',
  // Trust menus, if Orca exposes them via agentWait: blocked, never
  // auto-answered and never auto-trusted. Codex Homes must
  // pre-provision trust for the configured repo, or Pool must mark
  // the profile ineligible (CONTRACT.md / ADR-0021).
  'trust-prompt',
  'agent-trust-prompt',
  'trust-required',
  'workspace-trust-prompt',
  'folder-trust-prompt',
]);
const TRUST_AGENT_WAIT_PATTERN = /(^|-)trust($|-)/;
// Quota/usage-limit waits: terminal is alive but unusable; it must
// never absorb a wake (incident 2026-12-13).
const QUOTA_PATTERN = /quota|usage[-_ ]?limit|rate[-_ ]?limit|auth[-_ ]?required/;

function isBlockedAgentWait(wait) {
  const value = wait.trim().toLowerCase();
  return BLOCKED_AGENT_WAITS.has(value) || TRUST_AGENT_WAIT_PATTERN.test(value);
}

export function classifyTerminalStatus(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const status = raw.trim().toLowerCase();
  if (READY_STATUSES.has(status)) return 'ready';
  if (STARTED_STATUSES.has(status)) return 'started';
  if (isBlockedAgentWait(status)) return 'blocked';
  return 'unknown';
}

function programStatusValue(programStatus) {
  if (typeof programStatus === 'string') return programStatus;
  if (programStatus && typeof programStatus === 'object') {
    return typeof programStatus.state === 'string'
      ? programStatus.state
      : null;
  }
  return null;
}

function boundedWaitValue(agentWait) {
  if (typeof agentWait === 'string') return agentWait;
  if (agentWait && typeof agentWait === 'object') {
    for (const key of ['reason', 'code', 'status', 'kind']) {
      if (typeof agentWait[key] === 'string') return agentWait[key];
    }
  }
  return null;
}

/**
 * Classify one agent row from `orca worktree ps --agent-wait --json`:
 * 'ready' | 'started' | 'blocked' | 'unknown'. A blocked agentWait
 * wins over any state; started wins over ready (a turn has begun).
 */
export function classifyAgentReadiness(agent) {
  const wait = boundedWaitValue(agent?.agentWait);
  if (wait != null && QUOTA_PATTERN.test(wait.trim().toLowerCase())) {
    return 'quota_exhausted';
  }
  if (wait != null && isBlockedAgentWait(wait)) {
    return 'blocked';
  }
  // An explicitly dead PTY fails closed whatever the state claims.
  if (agent?.hasLivePty === false) return 'unknown';
  const statuses = [agent?.state, programStatusValue(agent?.programStatus)]
    .filter((raw) => typeof raw === 'string')
    .map((raw) => raw.trim().toLowerCase());
  if (statuses.some((raw) => QUOTA_PATTERN.test(raw))) {
    return 'quota_exhausted';
  }
  const classes = statuses.map((raw) => classifyTerminalStatus(raw));
  if (classes.includes('started')) return 'started';
  if (classes.includes('ready')) return 'ready';
  // Live-probe idle shape: state/programStatus.state 'done' with a
  // live PTY and no agentWait. An unrecognized agentWait (present but
  // not a bounded blocked value) or a missing PTY fails closed.
  if (
    statuses.includes('done') &&
    agent?.hasLivePty === true &&
    agent?.agentWait == null
  ) {
    return 'ready';
  }
  return 'unknown';
}

// Exact-worktree path comparison: unify slashes, collapse duplicate
// separators and `.`/`..` segments lexically, drop trailing slash,
// case-insensitive (Windows paths). Exact after normalization only —
// never a prefix match, so another worktree can never be selected.
function normalizeWorkspacePath(value) {
  if (value == null) return '';
  const unified = String(value).trim().replaceAll('\\', '/');
  if (unified === '') return '';
  const isAbsolute = unified.startsWith('/') || /^[a-zA-Z]:\//.test(unified);
  const segments = [];
  for (const segment of unified.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }
  let normalized = segments.join('/');
  if (unified.startsWith('/')) normalized = `/${normalized}`;
  return normalized.toLowerCase();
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
  // A shell's tui-idle surface cannot prove that the command sent to
  // it has become a Codex TUI. Adapter-created handles therefore need
  // an exact worktree-ps agent observation before delivery.
  const launchedHandles = new Set();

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

  async function terminalWaitStatus(handle) {
    const { code, stdout } = await runOrca([
      'terminal',
      'wait',
      '--terminal',
      handle,
      '--for',
      'tui-idle',
      '--timeout-ms',
      '5000',
      '--json',
    ]);
    if (code !== 0) return 'absent';
    const parsed = parseJsonLoose(stdout);
    const wait = parsed?.result?.wait ?? parsed?.wait;
    if (!wait || wait.handle !== handle) return 'absent';
    if (wait.satisfied === true) return 'ready';
    // A live TUI that has not reached idle (startup, trust/update menu,
    // or active work) is blocked for wake purposes. Never type into it
    // and never rotate merely because worktree ps omitted the workspace.
    if (wait.status === 'running') return 'blocked';
    return 'absent';
  }

  return {
    /**
     * Create one normal shell terminal in the exact worktree, wait for
     * that shell to become idle, then run the trusted `codex-tk N`
     * command inside it. The supervisor subsequently requires Codex
     * TUI readiness before it can deliver a Relay wake.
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
        !ALLOWED_PROFILE_NUMBERS.has(launcherProfile)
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
      const args = [
        'terminal',
        'create',
        '--worktree',
        worktreeSelector,
        '--title',
        boundedTitle,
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
      if (await terminalWaitStatus(handle) !== 'ready') {
        throw new LaunchError('shell_not_ready', 'Orca shell did not become ready');
      }
      const command = buildLaunchCommand(bin, launcherProfile);
      const sent = await runOrca([
        'terminal', 'send', '--terminal', handle, '--text', command,
        '--enter', '--json',
      ]);
      if (sent.code !== 0) {
        throw new LaunchError('terminal_launch_failed', 'Orca terminal send failed');
      }
      launchedHandles.add(handle);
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
     * Readiness of the launched terminal from the real
     * `orca worktree ps --agent-wait --json` envelope, scoped to the
     * exact configured worktree: only agents[] rows under a worktree
     * whose path exactly matches, matched by agents[].address to the
     * launched handle, are classified. Unrelated worktrees/agents in
     * the envelope are ignored. Returns 'ready' | 'started' |
     * 'blocked' | 'unknown' | 'absent'. A handle absent from the
     * exact worktree is 'absent', NOT 'exited': a just-created
     * terminal may not be registered in `worktree ps` yet, and only
     * the supervisor (which knows launch time and prior presence)
     * may classify exit after its bounded registration grace.
     * Ambiguity (duplicate exact worktrees or duplicate address
     * rows) is 'blocked' so no wake is sent. Unknown is never proof
     * of readiness.
     */
    async terminalStatus(handle) {
      const { code, stdout } = await runOrca([
        'worktree',
        'ps',
        '--agent-wait',
        '--json',
      ]);
      if (code !== 0) {
        throw new LaunchError(
          'orca_list_failed',
          `Orca worktree ps failed (exit ${code})`,
        );
      }
      const parsed = parseJsonLoose(stdout);
      const worktrees = parsed?.result?.worktrees ?? parsed?.worktrees;
      if (!Array.isArray(worktrees)) {
        throw new LaunchError(
          'invalid_terminal_list',
          'Orca worktree ps has no worktrees array',
        );
      }
      const wanted = normalizeWorkspacePath(workspacePath);
      const exact = worktrees.filter(
        (worktree) => normalizeWorkspacePath(worktree?.path) === wanted,
      );
      if (exact.length === 0) {
        return launchedHandles.has(handle) ? 'unknown' : terminalWaitStatus(handle);
      }
      const matches = exact.flatMap((worktree) =>
        Array.isArray(worktree?.agents)
          ? worktree.agents.filter((agent) => agent?.address === handle)
          : [],
      );
      if (matches.length === 0) {
        return launchedHandles.has(handle) ? 'unknown' : terminalWaitStatus(handle);
      }
      if (exact.length > 1 || matches.length > 1) return 'blocked';
      return classifyAgentReadiness(matches[0]);
    },
  };
}
