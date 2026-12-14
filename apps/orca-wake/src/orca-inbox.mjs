// WP-B — Orca inbox fast path (spike, see ../CONTRACT.md).
//
// The default CLI surface was verified against Orca 1.4.267 on the Owner's
// Windows host. Command templates remain injectable for stub tests and
// future Orca compatibility changes.
//
// Invariants: this layer only wakes. It never claims or ACKs on Relay
// (the woken agent does claim -> process -> ACK), never types into a
// terminal, and the wake text carries IDs only — no message content,
// no token. A send receipt means wake acceptance only — and a held
// receipt (recipient_delivery_held: mail stored while the recipient
// terminal is action-required, e.g. an interactive update menu) is
// NOT delivery and NOT proof a turn started. Held sends return
// { ok: false, held: true } so no wake cooldown is recorded.

import { execFile } from 'node:child_process';

export class OrcaUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'OrcaUnavailableError';
    // Bounded classification for the pool launcher: 'no_terminal' is
    // the only code that may trigger auto-launch; ambiguous or other
    // failures stay fail-closed.
    this.code = options?.code ?? 'orca_unavailable';
  }
}

// Verified against Orca 1.4.267 on Windows. Scope discovery to the exact
// workspace instead of dumping every Orca worktree (which can exceed the
// child-process buffer on busy hosts).
const DEFAULT_LIST_ARGS = [
  'terminal',
  'list',
  '--worktree',
  'path:{workspace}',
  '--json',
];
const DEFAULT_SEND_ARGS = [
  'orchestration',
  'send',
  '--to',
  '{handle}',
  '--subject',
  'KANSO Relay wake',
  '--body',
  '{text}',
  '--json',
];

const STALE_HANDLE_PATTERN =
  /stale|not found|no such|unknown (handle|terminal|agent)|disconnected/i;

const MAX_ERROR_CHARS = 200;

const HELD_RECEIPT_PATTERN =
  /recipient_delivery_held|delivery[_\s-]?held|action[_\s-]?required/i;

const BOUNDED_ORCA_ERROR_CODES = new Set([
  'no_active_sender_terminal',
  'recipient_delivery_held',
  'runtime_access_denied',
  'runtime_unavailable',
  'terminal_handle_stale',
  'terminal_not_found',
]);

function boundedOrcaErrorCode(stdout, stderr) {
  for (const raw of [stdout, stderr]) {
    const text = String(raw ?? '').trim();
    if (text === '') continue;
    try {
      const parsed = JSON.parse(text);
      const candidate = parsed?.error?.code ?? parsed?.code;
      if (BOUNDED_ORCA_ERROR_CODES.has(candidate)) return candidate;
    } catch {
      // Orca also prints a human-readable error line on stderr. Match only
      // the fixed allowlist so provider text or secrets can never become a
      // diagnostic code.
    }
    for (const candidate of BOUNDED_ORCA_ERROR_CODES) {
      if (text.includes(candidate)) return candidate;
    }
  }
  return 'orca_send_failed';
}

/**
 * True when an orchestration send receipt says delivery is held
 * (mail stored, recipient not deliverable / no turn started).
 * Checks parsed JSON string values and keys, then raw text.
 */
export function isHeldReceipt(stdout) {
  const text = String(stdout ?? '');
  if (text.trim() === '') return false;
  try {
    const parsed = JSON.parse(text.trim());
    const stack = [parsed];
    while (stack.length > 0) {
      const value = stack.pop();
      if (typeof value === 'string') {
        if (HELD_RECEIPT_PATTERN.test(value)) return true;
      } else if (Array.isArray(value)) {
        stack.push(...value);
      } else if (value && typeof value === 'object') {
        for (const [key, nested] of Object.entries(value)) {
          if (HELD_RECEIPT_PATTERN.test(key)) return true;
          stack.push(nested);
        }
      }
    }
    return false;
  } catch {
    return HELD_RECEIPT_PATTERN.test(text);
  }
}

/**
 * Wake notification text: queue entry / message IDs and the recipient
 * handle only. No message content ever travels through this layer.
 */
export function buildWakeText({ entryId, messageId, recipientHandle } = {}) {
  const lines = ['[KANSO Relay wake] You have pending work in your KANSO Relay inbox.'];
  if (entryId != null && entryId !== '') lines.push(`Queue entry ID: ${entryId}`);
  if (messageId != null && messageId !== '') lines.push(`Message ID: ${messageId}`);
  if (recipientHandle != null && recipientHandle !== '') {
    lines.push(`Recipient: ${recipientHandle}`);
  }
  lines.push(
    'Act now: claim the entry from Relay, read and process its message ' +
      'idempotently, then ACK it on Relay only after successful processing. ' +
      'Do not stop after merely reporting this notification or its IDs. ' +
      'This notification carries IDs only, no message content.',
    'If Relay environment variables are absent, use the explicit ' +
      'KANSO_RELAY_AGENT_CONFIG path when set; otherwise resolve the ' +
      'canonical workspace from `git rev-parse --git-common-dir` (never ' +
      'by searching for the worktree holding branch main), read ' +
      '`.local/relay-agent.local.json` there, and resolve its `tokenFile` ' +
      'relative to that config directory. Never print or log the token.',
  );
  return lines.join('\n');
}

function defaultExecImpl(cmd, args) {
  return new Promise((resolve, reject) => {
    // No shell: args are passed verbatim, so wake text / paths need no
    // quoting and cannot be reinterpreted by a shell.
    execFile(
      cmd,
      args,
      { windowsHide: true, maxBuffer: 1024 * 1024, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          // Spawn failure (ENOENT, EACCES, timeout kill, …): the command
          // did not run to a definitive exit code.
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

function substituteArgs(template, values) {
  return template.map((arg) =>
    String(arg)
      .replaceAll('{workspace}', values.workspace ?? '')
      .replaceAll('{handle}', values.handle ?? '')
      .replaceAll('{text}', values.text ?? '')
      .replaceAll('{selector}', values.selector ?? ''),
  );
}

function shortError(raw, redactText) {
  let text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (redactText) text = text.replaceAll(redactText, '[wake text redacted]');
  if (text.length > MAX_ERROR_CHARS) text = `${text.slice(0, MAX_ERROR_CHARS)}…`;
  return text;
}

/**
 * Normalize a path for exact-workspace comparison: unify slashes,
 * collapse duplicate separators and `.`/`..` segments lexically, drop a
 * trailing slash, and compare case-insensitively (Windows paths).
 * This is still an exact match after normalization — never a prefix or
 * "close enough" match, so another workspace can never be selected.
 */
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

function agentWorkspace(agent) {
  // The first field is injected from worktree.path by parseAgentList.
  // Keep legacy spellings for compatibility with custom list commands.
  const raw =
    agent?.workspace ??
    agent?.worktreePath ??
    agent?.workspacePath ??
    agent?.cwd ??
    agent?.workingDirectory ??
    agent?.path;
  if (raw != null && typeof raw === 'object') {
    return raw.path ?? raw.workspacePath ?? raw.name ?? '';
  }
  return raw ?? '';
}

function agentHandle(agent) {
  const handle =
    agent?.address ?? agent?.handle ?? agent?.terminalHandle ?? agent?.id ?? agent?.name;
  return handle == null ? '' : String(handle);
}

function matchesSelector(agent, selector) {
  const wanted = String(selector).toLowerCase();
  return [
    agent?.address,
    agent?.handle,
    agent?.terminalHandle,
    agent?.orcaSessionId,
    agent?.id,
    agent?.name,
  ].some(
    (field) => field != null && String(field).toLowerCase() === wanted,
  );
}

function isWakeTarget(agent) {
  // Scoped terminal-list output includes plain shell/controller terminals.
  // They are valid Orca terminals and sender contexts, but are not agents
  // that may receive a Relay wake. Legacy/custom list shapes without an
  // explicit identity field remain supported.
  if (agent?.__orcaTerminalList === true) {
    return typeof agent.agentIdentity === 'string' && agent.agentIdentity !== '';
  }
  return true;
}

function parseAgentList(stdout) {
  const text = String(stdout ?? '').trim();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Tolerate preamble/trailing noise around a JSON payload.
    const start = Math.min(
      ...['[', '{'].map((ch) => {
        const idx = text.indexOf(ch);
        return idx === -1 ? Number.POSITIVE_INFINITY : idx;
      }),
    );
    const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
    if (!Number.isFinite(start) || end <= start) {
      throw new OrcaUnavailableError('Orca list output is not valid JSON');
    }
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      throw new OrcaUnavailableError('Orca list output is not valid JSON');
    }
  }
  // Orca 1.4.267 terminal-list envelope.
  if (Array.isArray(parsed?.result?.terminals)) {
    return parsed.result.terminals.map((terminal) => ({
      ...terminal,
      __orcaTerminalList: true,
    }));
  }

  // Also accept worktree-ps output for custom/legacy listArgs.
  // Copy the parent path onto each agent so exact-workspace matching stays
  // fail-closed even though the agent row itself has no workspace field.
  const worktrees = parsed?.result?.worktrees ?? parsed?.worktrees;
  if (Array.isArray(worktrees)) {
    return worktrees.flatMap((worktree) =>
      Array.isArray(worktree?.agents)
        ? worktree.agents.map((agent) => ({ ...agent, workspace: worktree.path }))
        : [],
    );
  }
  if (Array.isArray(parsed)) return parsed;
  for (const key of ['agents', 'data', 'terminals', 'items', 'results']) {
    if (Array.isArray(parsed?.[key])) return parsed[key];
  }
  throw new OrcaUnavailableError(
    'Orca list output has no agent array (expected array, {agents:[...]} or {data:[...]})',
  );
}

export function createOrcaInbox({
  orcaBin = 'orca',
  workspacePath,
  agentSelector,
  execImpl = defaultExecImpl,
  listArgs = DEFAULT_LIST_ARGS,
  sendArgs = DEFAULT_SEND_ARGS,
} = {}) {
  async function runOrca(args, redactText) {
    let result;
    try {
      result = await execImpl(orcaBin, args);
    } catch (error) {
      if (error instanceof OrcaUnavailableError) throw error;
      const code = error?.code ? ` (${error.code})` : '';
      throw new OrcaUnavailableError(
        `Orca CLI unavailable${code}: ${shortError(error?.message ?? error, redactText)}`,
        { cause: error },
      );
    }
    return {
      code: result?.code ?? 0,
      stdout: result?.stdout ?? '',
      stderr: result?.stderr ?? '',
    };
  }

  /**
   * Discover the single agent for exactly `workspacePath` (and
   * `agentSelector` when given). Zero or ambiguous matches throw
   * OrcaUnavailableError — never guess, never another workspace.
   * Returns { handle }.
   */
  async function resolveTarget() {
    if (!workspacePath) {
      throw new OrcaUnavailableError('Orca workspace path is not configured');
    }
    const args = substituteArgs(listArgs, {
      workspace: workspacePath,
      selector: agentSelector,
    });
    const { code, stdout, stderr } = await runOrca(args);
    if (code !== 0) {
      throw new OrcaUnavailableError(
        `Orca list failed (exit ${code}): ${shortError(stderr || stdout)}`,
      );
    }
    const agents = parseAgentList(stdout);
    const wantedWorkspace = normalizeWorkspacePath(workspacePath);
    const matches = agents.filter((agent) => {
      if (!isWakeTarget(agent)) return false;
      if (normalizeWorkspacePath(agentWorkspace(agent)) !== wantedWorkspace) return false;
      if (agentSelector != null && agentSelector !== '' && !matchesSelector(agent, agentSelector)) {
        return false;
      }
      return true;
    });
    if (matches.length === 0) {
      throw new OrcaUnavailableError(
        `No Orca agent found for workspace ${workspacePath}` +
          (agentSelector ? ` matching selector ${agentSelector}` : ''),
        { code: 'no_terminal' },
      );
    }
    if (matches.length > 1) {
      throw new OrcaUnavailableError(
        `Ambiguous Orca agents for workspace ${workspacePath}: ${matches.length} matches` +
          (agentSelector ? ` for selector ${agentSelector}` : ' (set an agent selector)'),
        { code: 'ambiguous_terminal' },
      );
    }
    const handle = agentHandle(matches[0]);
    if (handle === '') {
      throw new OrcaUnavailableError(
        `Orca agent for workspace ${workspacePath} has no usable handle`,
      );
    }
    return { handle };
  }

  /**
   * Send one wake notification to a resolved handle. A receipt means
   * wake acceptance only — not Relay processing or ACK. A held
   * receipt returns { ok: false, held: true,
   * code: 'recipient_delivery_held' }: mail is stored but the
   * recipient is not deliverable and no turn has started, so this
   * must never be recorded as a successful wake. Spawn failure
   * throws OrcaUnavailableError; a definitive non-zero exit returns
   * { ok: false, staleHandle, error }.
   */
  async function sendWake({ handle, text } = {}) {
    if (!handle) {
      return { ok: false, staleHandle: false, error: 'No Orca handle to send to' };
    }
    const args = substituteArgs(sendArgs, {
      workspace: workspacePath,
      handle,
      text,
      selector: agentSelector,
    });
    const { code, stdout, stderr } = await runOrca(args, text);
    if (code === 0) {
      if (isHeldReceipt(stdout)) {
        return {
          ok: false,
          held: true,
          code: 'recipient_delivery_held',
          staleHandle: false,
          receipt: String(stdout).trim(),
          error: 'Orca delivery held: recipient not deliverable, no turn started',
        };
      }
      return { ok: true, receipt: String(stdout).trim() };
    }
    const detail = shortError(stderr || stdout, text);
    return {
      ok: false,
      code: boundedOrcaErrorCode(stdout, stderr),
      staleHandle: STALE_HANDLE_PATTERN.test(`${stderr}\n${stdout}`),
      error: detail ? `Orca send failed (exit ${code}): ${detail}` : `Orca send failed (exit ${code})`,
    };
  }

  /**
   * Resolve + send exactly one wake. On a stale-handle failure (the
   * first send definitively failed, so no dual-send risk) re-resolve
   * once and, only if the handle changed, send once to the replacement.
   * First-resolve failure throws OrcaUnavailableError; a failed
   * re-resolve or unchanged handle returns { ok: false, ... }.
   */
  async function wakeOnce({ text } = {}) {
    const { handle } = await resolveTarget();
    const first = await sendWake({ handle, text });
    if (first.ok) {
      return { ok: true, handle, receipt: first.receipt, recovered: false };
    }
    if (first.held) {
      // Mail already stored for this handle: never resend a duplicate.
      return {
        ok: false,
        held: true,
        code: 'recipient_delivery_held',
        handle,
        recovered: false,
        error: first.error,
      };
    }
    if (!first.staleHandle) {
      return { ok: false, handle, recovered: false, error: first.error };
    }

    let replacement;
    try {
      replacement = await resolveTarget();
    } catch (error) {
      return {
        ok: false,
        handle,
        recovered: false,
        error: `${first.error}; re-resolve failed: ${shortError(error?.message ?? error, text)}`,
      };
    }
    if (replacement.handle === handle) {
      return {
        ok: false,
        handle,
        recovered: false,
        error: `${first.error}; re-resolved handle is unchanged, not resending`,
      };
    }
    const second = await sendWake({ handle: replacement.handle, text });
    if (second.ok) {
      return { ok: true, handle: replacement.handle, receipt: second.receipt, recovered: true };
    }
    return { ok: false, handle: replacement.handle, recovered: false, error: second.error };
  }

  return { resolveTarget, sendWake, wakeOnce };
}
