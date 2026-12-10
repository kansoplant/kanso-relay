# Deployment — Native Hook (M3)

Audience: the operator who installs and runs the per-agent hook
(`apps/hook/hook.sh`). This guide covers the **local/dev and
single-host** setup. Production deployment (hosting target, TLS,
secret store) is M5; the hook itself does not change for production
except for `KANSO_RELAY_URL` (HTTPS) and where the token file lives.

Related: `apps/hook/README.md` (mechanism + environment variables),
`docs/deployment/native-hook.md` (Native Hook module: install,
configure, test, remove — start here for a fresh install),
`docs/adr/0006-hook-wake-mechanism.md` (why poll, 10 s),
`docs/adr/0011-hook-wake-serialisation-fallback.md` (serialisation +
fallback interval — partly superseded by ADR-0014 and ADR-0016),
`docs/adr/0014-hook-wake-harness-protocol.md` (the real wake
mechanism, verified 2026-12-08), `docs/adr/0016-fallback-staleness-
gated-hook.md` (the fallback: harness-polled, staleness-gated —
the cron-worker proposal is rejected), `docs/api/rest.md` §5.7 (queue
contract).

## 1. Prerequisites

| Requirement | Note |
|---|---|
| Relay API reachable | Dev: `http://localhost:3000`; production: `https://<relay-host>` (TLS required) |
| `bash`, `curl`, `jq`, `flock` | `flock` is used for the worker lock (Linux `util-linux`); the hook refuses to start without `curl`/`jq` |
| Per-agent token | Issued by an admin via `POST /admin/agents/:agentId/tokens` (`scope: messaging`); plaintext shown once — save it immediately, never commit it, never put it in a shared doc |
| One state dir per agent | `HOOK_BASE_DIR` (e.g. `~/.kanso-relay/hook`); two agents must never share one |

## 2. Install

```bash
# Token file, readable only by the agent user:
install -m 700 -d ~/.config/kanso-relay
install -m 600 /dev/null ~/.config/kanso-relay/token
printf '%s' 'kr_<paste-once-token-here>' > ~/.config/kanso-relay/token

# State dir (one per agent):
install -m 700 -d ~/.kanso-relay/hook
```

The hook script itself needs no install step — it runs from the repo
(`apps/hook/hook.sh`) or from a copy of that file. It writes only
under `HOOK_BASE_DIR`.

## 3. Smoke test (test mode — wakes nothing real)

```bash
export KANSO_RELAY_URL=http://localhost:3000
export KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token
export HOOK_BASE_DIR=~/.kanso-relay/hook

# Dry run: reports the pending count, claims/wakes nothing.
HATCH_HOOK_DRY_RUN=1 bash apps/hook/hook.sh --once

# One real cycle in test mode: a pending batch is claimed and the
# payload is appended to $HOOK_BASE_DIR/results/wakes.jsonl.
bash apps/hook/hook.sh --once
cat ~/.kanso-relay/hook/results/wakes.jsonl
```

If the queue is empty the hook prints `silent: kanso-relay queue
empty` and exits 0. If the relay is unreachable it logs
`kanso_relay_relay_unreachable` and exits 0 — never a crash, never a
wake. A `401`/`403` means the token is wrong, revoked or expired:
re-issue it (the hook never logs the token, so check the token file
itself, not the hook output).

## 4. Run modes

### 4.1 Standalone daemon (simplest)

```bash
KANSO_RELAY_URL=http://localhost:3000 \
KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token \
HOOK_BASE_DIR=~/.kanso-relay/hook \
bash apps/hook/hook.sh --loop
```

`--loop` polls every `HOOK_POLL_INTERVAL_SECONDS` (default 10).
Run it under a supervisor (`systemd`, `tmux`, `nohup`) so it survives
logout. It holds no lock between cycles, so a restart is safe: any
batch claimed but not yet acked is requeued by the server after its
300 s lease and picked up on the next poll.

### 4.2 Invoked per poll (Hatch runtime)

The Hatch runtime invokes the hook every 10 s through a registered
**hook definition** (`~/hooks/definitions/kanso-relay-hook.json`,
`script_path` → the wrapper `~/hooks/scripts/kanso-relay-hook.sh`,
which sets the environment and execs `apps/hook/hook.sh --once`).
Set `WAKE_COMMAND=hatch` and `HATCH_HOOK_RUNTIME` to the runtime
file so the hook calls the runtime's `wake` function.

**How the real wake works (verified 2026-12-08, ADR-0014):** the
wake does NOT go through the `hatch` binary — that binary is a
daemon service binary (`-h`/`-V` only, no wake subcommand) and never
had a wake path. The wake goes through the **harness stdout
protocol**: the harness runs the registered hook script with
`HATCH_HOOK_RUNTIME` pointing at
`~/hooks/runtime/hatch_hook_runtime.sh`; the runtime's `wake()`
prints one line, `HATCH_HOOK_RESULT:{"decision":"wake",...}`, and
exits the hook process at once; the harness reads that line and
spawns the worker. The same file provides `silent()` and `log()`.
So `HATCH_HOOK_RUNTIME` must be set (the wrapper defaults it when
the harness has not) — `hook.sh` with `WAKE_COMMAND=hatch` and no
runtime exits 2 ("no runtime `wake` function"), which is a config
error, not evidence that no wake mechanism exists.

**Correction of the M5 record:** the M5 verdict (2026-12-08) said
"no real runtime wake is callable on this machine" because the
investigation looked for a `wake` subcommand in the `hatch` binary
and for a `wake` function in the repo, and found neither. That
conclusion was wrong: the runtime file existed at
`~/hooks/runtime/hatch_hook_runtime.sh` all along (it is what the
PoC hooks used), and the hook side of the hatch path was verified
with a simulated runtime delegating synchronously to
`apps/hook/sim-worker.sh` (see
`docs/recovery/recovery-verification.md` §1). What M5 correctly
established — and what still stands — is that **no end-to-end real
wake had been demonstrated**: no hook definition was registered, so
the full chain (message sent → hook detects → real worker woken →
reads via MCP inbox → ack) had never run. The M-1 FAIL therefore
rests on missing end-to-end verification, not on a missing wake
mechanism. The reuse work (task WAKE-REUSE-2026-12-08, branch
`reuse/native-hook`) registers the definition (starts DISABLED,
dry-run first) and verifies the chain end to end; until that
verification passes, do not treat `WAKE_COMMAND=hatch` as
production-verified.

Two consequences of the protocol that the operator must know
(ADR-0014): (1) `wake()` **exits the hook process immediately**, so
the flock on `state/worker.lock` is released at the wake, not held
for the worker run — the lock serialises hook poll cycles only, not
worker runs; (2) no code after the wake call in `hook.sh` ever runs
on the real path, which is why `record_seen` runs *before*
`dispatch_wake`.

### 4.3 Custom wake command

```bash
WAKE_COMMAND=/usr/local/bin/wake-worker bash apps/hook/hook.sh --loop
```

The command is invoked as `<path> '<payload-json>'` where the payload
is `{batch_id, entry_ids[], message_ids[], count,
detected_at_epoch_ms, lease_seconds}` (IDs only — never message
content; the worker reads content via the MCP inbox). The command
**must be synchronous**: it returns only when the worker is done.
An async launcher breaks serialisation (ADR-0011).

## 5. Fallback polling — staleness-gated hook (ADR-0016)

**The fallback is implemented** (2026-12-08, post-MVP): a second
hook definition, `kanso-relay-fallback-hook`, polls every **60 s**
and runs the same `hook.sh` in fallback mode
(`HOOK_FALLBACK_MODE=1`, wrapper
`apps/hook/kanso-relay-fallback-hook.sh`, definition template
`apps/hook/kanso-relay-fallback-hook.json`, starts DISABLED —
install per `docs/deployment/native-hook.md` §6). It is NOT a Muse
cron: a 60 s cron would burn one agent turn per tick (1,440/day)
even with an empty inbox, violating the Owner's first fallback
priority — see ADR-0016 §1 for the rejected cron-worker proposal.

How it works: in fallback mode the hook adds one gate after
`GET /queue` — it compares the age of the **oldest** pending entry
(`createdAt`, `GET /queue` is ordered oldest first) against
`HOOK_STALE_AFTER_SECONDS` (default 60). While the primary hook is
healthy it claims every batch within ~10 s, so the fallback sees
only fresh work and goes silent: no claim, no seen write, no wake,
zero quota. When the primary has missed ≥ 6 polls (oldest pending
≥ 60 s), the fallback claims the whole batch and wakes exactly as
the primary would; the wake payload carries `"source": "fallback"`
(primary wakes carry `"source": "hook"`), so a fallback wake in
`results/wakes.jsonl` is itself the signal that the primary is down.
A missing/unparseable `createdAt` is treated as stale (fail-safe
toward delivery). Retries after a lease expiry are bounded by the
server's 5-attempt dead-letter, and a re-delivery inside the 240 s
seen window is suppressed — verified end to end in
`apps/hook/fallback.test.sh` (52 checks: no wake on fresh work, no
double wake after the primary claimed, exactly 5 wakes for one
never-acked message then silence after dead-letter).

The fallback **must** share the primary's `HOOK_BASE_DIR` (same
lock and seen file) and token file — sharing is what keeps it from
racing the primary. Never point it at a separate state dir.

What it covers: primary definition disabled/removed, primary
wrapper broken, primary hook process stuck/crashed. What it does
**not** cover: harness down (no hook definition runs at all —
nothing outside the harness can spawn a worker), `hook.sh` itself
broken (shared script, by design), token invalid, relay down.
In all uncovered cases messages stay safe in PostgreSQL and are
delivered when the mechanism is restored — but latency is unbounded
until then, so treat "hook down" as an incident, not a degraded mode
you can wait out: restore the hook (§7) and check the fallback
definition is enabled.

History: ADR-0011 §3 specified a 60 s cron running `hook.sh
--once`, but that cron was never registered — and a cron running
`hook.sh --once` could not wake a worker anyway (outside the
harness there is no runtime `wake`; test mode only logs to
`results/wakes.jsonl`). ADR-0014 §3 proposed a cron whose turn
itself does the worker's job; ADR-0016 rejects that proposal on
quota grounds and implements the harness-polled gate instead.

## 6. Token rotation

The hook reads the token once at process start. To rotate:

1. Admin issues a new token and revokes the old one
   (`docs/api/rest.md` §5.4). Revocation is immediate.
2. Replace the token file (keep mode `600`).
3. Restart the hook (`--loop` process or runtime registration).

A hook running with a revoked token logs `kanso_relay_queue_http`
`401` every poll and wakes nothing — that log line is the signal to
rotate.

## 7. Operations / troubleshooting

| Symptom | Meaning / action |
|---|---|
| `silent: kanso-relay queue empty` every 10 s | Normal idle behaviour (0 token when idle) |
| `silent: kanso-relay worker busy, deferring poll` | A worker is running; the next batch waits. Normal under load. If it persists for longer than one worker run, see below |
| `kanso_relay_relay_unreachable` | Relay down or URL wrong. The hook retries next poll; messages are safe in PostgreSQL |
| `kanso_relay_queue_http: 401/403` | Token wrong/revoked/expired — rotate (§6) |
| `kanso_relay_claim_http: 429` | Rate limit (60 req/min/agent). The hook polls 6/min, so this means something else is hammering the API with the same token |
| `kanso_relay_wake_failed` | `WAKE_COMMAND` exited non-zero. The batch stays claimed; its lease expires in ≤ 300 s and the next poll re-claims and retries |
| Worker-busy deferral that never clears | A worker is stuck (never returns). Check `state/worker.info` (`<pid> <epoch> <batch_id>`), inspect the worker process, kill it if it is genuinely stuck, then the next poll resumes. Do **not** delete `state/worker.lock` by hand while a worker is alive — the flock is held by the hook process, and removing the file does not release it; kill the stuck worker instead |
| Queue depth grows (`GET /admin/queues`) while the hook is silent | The hook is not running, or the worker keeps failing. Check the hook process and the worker logs. The fallback (§5) covers a dead primary definition/wrapper, not a dead harness — if the fallback is also silent, the harness itself may be down: restore it rather than waiting for a fallback tick |

State files (all under `HOOK_BASE_DIR`):

- `state/seen.txt` — `<epoch_seconds> <message_id>` lines, dedup
  window 240 s, capped at 10,000 lines. Safe to delete (worst case:
  one duplicate wake for a message re-delivered inside the window).
- `state/worker.lock` — the flock file. Never delete it to "fix" a
  stuck worker; kill the worker (§7 table).
- `state/worker.info` — observability only (`<pid> <epoch>
  <batch_id>`).
- `results/wakes.jsonl` — test-mode wake log (one JSON object per
  wake). Contains only IDs, never message content or tokens. Each
  entry carries `"source": "hook"` (primary) or `"source":
  "fallback"` (ADR-0016), so a fallback wake is recognisable in
  the log.

## 8. Security notes

- The token file must be mode `600`, owned by the agent user. Never
  pass the token on a command line (it would appear in the process
  list); use `KANSO_RELAY_TOKEN_FILE`.
- The hook never logs the token or message content. Its log lines
  contain at most batch IDs, message/entry IDs (UUIDs) and counts.
- The wake payload contains IDs only. The worker fetches content via
  the MCP inbox with its own token.
- The hook makes no AI model call and no outbound connection except
  to `KANSO_RELAY_URL`.
