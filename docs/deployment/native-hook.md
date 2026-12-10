# Deployment — Native Hook module (install, configure, test, remove)

Audience: the operator who installs the per-agent KANSO Relay hook
from scratch. This document is self-contained: follow it top to
bottom on a fresh machine and the hook will be installed. It
replaces the scattered install notes in `docs/deployment/hook.md`
§2 and `apps/hook/README.md` ("Đăng ký / chạy hook thật"); those
documents describe the mechanism, this one is the procedure.

Related: `docs/deployment/hook.md` (run modes, troubleshooting),
`apps/hook/README.md` (mechanism, environment variables),
`docs/adr/0014-hook-wake-harness-protocol.md` (the verified wake
mechanism), `docs/adr/0011-hook-wake-serialisation-fallback.md`
(partly superseded by ADR-0014 and ADR-0016),
`docs/adr/0016-fallback-staleness-gated-hook.md` (the fallback:
harness-polled, staleness-gated — the cron-worker proposal is
rejected), `docs/api/rest.md` §5.7 (queue contract).

## 0. How it works (30-second version)

```
relay queue (PostgreSQL) ──REST──> hook.sh --once (poll, claim 1 batch)
        │  wrapper sets env, execs hook.sh
        │  hook calls runtime wake()
        ▼
HATCH_HOOK_RESULT:{"decision":"wake",...}  (one stdout line)
        │  harness reads the line
        ▼
worker spawns ──MCP inbox──> reads content ──REST /queue/ack──> done
```

The wake does **not** go through the `hatch` binary (a daemon
binary, `-h`/`-V` only). It goes through the **harness stdout
protocol**: the harness runs the registered hook script with
`HATCH_HOOK_RUNTIME` pointing at
`~/hooks/runtime/hatch_hook_runtime.sh`; that file's `wake()` prints
the `HATCH_HOOK_RESULT` line and **exits the hook process at once**;
the harness reads the line and spawns the worker. `silent()` works
the same way. Two consequences: (1) the hook definition has **no
`env` field**, so a wrapper script sets the environment; (2) no code
after the `wake` call in `hook.sh` ever runs on the real path, and
the flock is released at the wake (it serialises poll cycles only,
not worker runs) — see ADR-0014.

Components:

| Component | Path | Source of truth |
|---|---|---|
| Hook script | `apps/hook/hook.sh` in the repo | repo |
| Wrapper (sets env, execs hook) | `~/hooks/scripts/kanso-relay-hook.sh` | `apps/hook/kanso-relay-hook.sh` in the repo — never edit the installed copy directly |
| Hook definition | `~/hooks/definitions/kanso-relay-hook.json` | template `apps/hook/kanso-relay-hook.json` in the repo; the installed copy is the live registration (starts DISABLED) |
| Fallback wrapper (fallback mode) | `~/hooks/scripts/kanso-relay-fallback-hook.sh` | `apps/hook/kanso-relay-fallback-hook.sh` in the repo — never edit the installed copy directly |
| Fallback definition (60 s poll) | `~/hooks/definitions/kanso-relay-fallback-hook.json` | template `apps/hook/kanso-relay-fallback-hook.json` in the repo; the installed copy is the live registration (starts DISABLED) — see §6 |
| Hook runtime | `~/hooks/runtime/hatch_hook_runtime.sh` | the harness installation (read-only here) |
| Agent token file | `~/.config/kanso-relay/token`, mode `600` | issued by a relay admin, saved once |
| State dir (one per agent) | `~/.kanso-relay/hook` | created at install; holds `state/` + `results/` — **shared by the primary hook and the fallback** (same lock, same seen file) |

## 1. Prerequisites

| Requirement | Note |
|---|---|
| Relay API reachable | Dev: `http://localhost:3000`; production: `https://<relay-host>` (TLS required) |
| `bash`, `curl`, `jq`, `flock` | `flock` is used for the worker lock (Linux `util-linux`); the hook refuses to start without `curl`/`jq` |
| KANSO Relay repo checkout | `~/workspace/projects/kanso-relay` (the `main` checkout; during verification of an unmerged branch, point `KANSO_RELAY_HOOK_SH` at the worktree's `apps/hook/hook.sh` instead — see §2) |
| Per-agent token | Issued by an admin via `POST /admin/agents/:agentId/tokens` (`scope: messaging`); plaintext shown once — save it immediately, never commit it, never put it in a shared doc |
| One state dir per agent | `HOOK_BASE_DIR` (e.g. `~/.kanso-relay/hook`); two agents must never share one |
| Harness hook support | The harness must be able to register a hook definition and set `HATCH_HOOK_RUNTIME` per invocation (verified: it does — the PoC definitions `poc-gateway-batch` / `poc-realtime-wake-test` ran on it) |

## 2. Install

```bash
# 1. Token file, readable only by the agent user:
install -m 700 -d ~/.config/kanso-relay
install -m 600 /dev/null ~/.config/kanso-relay/token
printf '%s' 'kr_<paste-once-token-here>' > ~/.config/kanso-relay/token

# 2. State dir (one per agent):
install -m 700 -d ~/.kanso-relay/hook

# 3. Wrapper — copy from the repo (the single source of truth),
#    or symlink it so repo updates take effect without re-copying:
cp ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-hook.sh \
   ~/hooks/scripts/kanso-relay-hook.sh
chmod +x ~/hooks/scripts/kanso-relay-hook.sh
# Alternative: ln -sf ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-hook.sh \
#                ~/hooks/scripts/kanso-relay-hook.sh

# 4. Definition — starts DISABLED. Copy the shipped definition
#    (repo template: apps/hook/kanso-relay-hook.json — same file as
#    the installed one; the repo copy is the template, the installed
#    copy is the live registration) and check it parses
#    (do NOT enable it yet — see §4):
cp ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-hook.json \
   ~/hooks/definitions/kanso-relay-hook.json
python3 -m json.tool ~/hooks/definitions/kanso-relay-hook.json > /dev/null \
  && echo "definition JSON OK"
jq -e '.enabled == false' ~/hooks/definitions/kanso-relay-hook.json > /dev/null \
  && echo "definition starts DISABLED (correct)"
```

Notes on step 3–4:

- The wrapper defaults are: `KANSO_RELAY_URL=http://localhost:3000`,
  `KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token`,
  `HOOK_BASE_DIR=~/.kanso-relay/hook`,
  `WAKE_COMMAND=hatch`,
  `HATCH_HOOK_RUNTIME=~/hooks/runtime/hatch_hook_runtime.sh`
  (only when the harness has not set it),
  `KANSO_RELAY_HOOK_SH=~/workspace/projects/kanso-relay/apps/hook/hook.sh`.
  Override any of them by exporting the variable before the harness
  invokes the wrapper, or by editing the installed wrapper — but
  prefer editing the **repo** copy (`apps/hook/kanso-relay-hook.sh`)
  and re-copying, so the repo stays the single source of truth.
- While a hook change is still on an unmerged branch, set
  `KANSO_RELAY_HOOK_SH` to that worktree's `apps/hook/hook.sh`
  (e.g. `~/workspace/projects/worktrees/kanso-relay-hook-reuse/apps/hook/hook.sh`)
  in the wrapper's environment; switch it back to the main checkout
  after the branch merges. Worktree paths are temporary by nature —
  never treat one as the permanent install path.
- The definition file is per-machine state, not repo content: it
  lives only in `~/hooks/definitions/`. Its fields must match the
  PoC schema exactly (`version`, `id`, `enabled`, `script_path`,
  `prompt`, `poll_interval_secs`, `script_timeout_secs`, `delivery`,
  `presentation_locale`, `created_at_ms`, `updated_at_ms` — no
  `env` field exists). `script_path` must point at the wrapper,
  `poll_interval_secs` is 10, `script_timeout_secs` is 30,
  `delivery.surface` is `"main"`.

## 3. Configure

Environment variables the wrapper sets (all overridable; see the
wrapper header for defaults):

| Variable | Default | Meaning |
|---|---|---|
| `KANSO_RELAY_URL` | `http://localhost:3000` | Relay base URL (HTTPS in production) |
| `KANSO_RELAY_TOKEN_FILE` | `~/.config/kanso-relay/token` | File holding the agent Bearer token, mode `600` (preferred over env) |
| `KANSO_RELAY_TOKEN` | — | Plaintext token fallback; prefer the file — never pass the token on a command line |
| `HOOK_BASE_DIR` | `~/.kanso-relay/hook` | Per-agent state/results dir |
| `KANSO_RELAY_HOOK_SH` | `~/workspace/projects/kanso-relay/apps/hook/hook.sh` | Path to the repo hook script |
| `WAKE_COMMAND` | `hatch` (forced by the wrapper) | How the hook wakes the worker |
| `HATCH_HOOK_RUNTIME` | `~/hooks/runtime/hatch_hook_runtime.sh` (if unset) | The harness hook runtime file |
| `HATCH_HOOK_DRY_RUN` | `0` | `1` = report only, never claim or wake (set by the harness for dry runs) |
| `HOOK_POLL_INTERVAL_SECONDS` | `10` | Poll interval in `--loop` mode (standalone daemon only) |
| `HOOK_SEEN_TTL_SECONDS` | `240` | Local dedup window; must stay < the 300 s server lease |
| `HOOK_FALLBACK_MODE` | `0` (primary wrapper) / `1` (fallback wrapper, forced) | Fallback mode: act only on stale pending work (ADR-0016) |
| `HOOK_STALE_AFTER_SECONDS` | `60` | Staleness threshold in fallback mode; the primary polls every 10 s, so 60 s means ≥ 6 missed polls |

The worker prompt lives in the definition's `prompt` field. It tells
the woken worker, in order: (1) record its start time FIRST with
``date +%s%3N``; (2) read the payload (`batch_id`, `entry_ids`,
`message_ids`, `count`, `detected_at_epoch_ms`, `lease_seconds` —
IDs only, never content); (3) read the claimed messages via the MCP
`inbox` tool (`{"status":"claimed","limit":100}`); (4) process, then
ack via REST `POST {KANSO_RELAY_URL}/queue/ack` with
`{"batchId": "<batch_id>", "entryIds": [...]}` (idempotent); (5)
renew the lease via `POST /queue/renew` if processing runs past
~240 s; (6) log one JSON line per wake to
`~/workspace/operations/agent-state/kanso-relay-hook/results/wakes.jsonl`.
Edit the prompt only by editing the definition file and re-running
the dry-run (§4).

## 4. Test (dry-run first, then enable)

New hooks start **disabled**. Never enable before inspecting a
dry-run result.

```bash
# 0. Syntax checks (no relay, no harness needed):
bash -n ~/hooks/scripts/kanso-relay-hook.sh && echo "wrapper syntax OK"
bash -n ~/workspace/projects/kanso-relay/apps/hook/hook.sh && echo "hook syntax OK"
python3 -m json.tool ~/hooks/definitions/kanso-relay-hook.json > /dev/null \
  && echo "definition JSON OK"

# 1. Dry run through the wrapper (reports only, claims/wakes nothing).
#    Point KANSO_RELAY_HOOK_SH at the worktree hook while verifying
#    an unmerged branch; omit it once the branch is merged.
export KANSO_RELAY_HOOK_SH=~/workspace/projects/kanso-relay/apps/hook/hook.sh
export KANSO_RELAY_URL=http://localhost:3000
export KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token
export HOOK_BASE_DIR=~/.kanso-relay/hook
HATCH_HOOK_DRY_RUN=1 bash ~/hooks/scripts/kanso-relay-hook.sh
# Expected with a pending batch: a HATCH_HOOK_RESULT line with
# "decision":"silent", reason "kanso-relay dry-run: would wake for
# pending batch", payload {"pending": N}. Expected with an empty
# queue: "kanso-relay queue empty". Exit 0 in both cases.
# A dry run never claims, never wakes, never consumes a detection.

# 2. Live-path check against a stub relay (optional, no live relay):
#    run a stub that answers GET /queue and POST /queue/claim, then
#    run the wrapper without HATCH_HOOK_DRY_RUN. Expect a
#    HATCH_HOOK_RESULT line with "decision":"wake" and the batch
#    payload, exit 0, the message ID recorded in
#    $HOOK_BASE_DIR/state/seen.txt, and the lock free afterwards
#    (flock -n $HOOK_BASE_DIR/state/worker.lock -c 'echo free').
#    No worker spawns from a manual run — only the harness spawns
#    workers, by reading the HATCH_HOOK_RESULT line.

# 3. Enable (only after the dry-run result has been inspected):
#    set "enabled": true in ~/hooks/definitions/kanso-relay-hook.json
#    (via the harness's hooks.enable flow) and verify one live wake:
#    send a test message, confirm the worker starts (its first action
#    is `date +%s%3N`), reads via MCP inbox, and acks — then confirm
#    the queue is empty and exactly one wake line was logged.
```

## 5. Run modes

- **Harness (production shape):** the harness invokes the wrapper
  every 10 s (`poll_interval_secs`). This is the only mode that
  wakes a real worker.
- **Standalone daemon:** `bash apps/hook/hook.sh --loop` polls every
  `HOOK_POLL_INTERVAL_SECONDS` (default 10) but wakes nothing real
  unless `WAKE_COMMAND` points at a synchronous worker command —
  under the harness use the wrapper instead. See
  `docs/deployment/hook.md` §4.1/§4.3.
- **One cycle:** `bash apps/hook/hook.sh --once` (what the wrapper
  execs). Useful for manual checks; outside the harness it cannot
  wake a worker.

## 6. Fallback — staleness-gated hook (ADR-0016)

The fallback is a **second hook definition** that polls every
**60 s** and runs the same `hook.sh` in fallback mode
(`HOOK_FALLBACK_MODE=1`). It is NOT a Muse cron: a 60 s cron would
burn one agent turn per tick (1,440/day) even with an empty inbox,
violating the Owner's first fallback priority — ADR-0016 §1
records the rejected cron-worker proposal and the evaluation
against all three priorities (no quota burn when empty, no loops,
no duplicate processing).

How it works: in fallback mode the hook acts ONLY on stale pending
work — after `GET /queue` it compares the age of the oldest pending
entry against `HOOK_STALE_AFTER_SECONDS` (default 60). While the
primary hook is healthy it claims every batch within ~10 s, so the
fallback stays silent (no claim, no wake, zero quota). When the
primary has missed ≥ 6 polls, the fallback claims the whole batch
and wakes exactly as the primary would; the wake payload carries
`"source": "fallback"`. Degraded detection latency is 60–120 s.
Retries after a lease expiry are bounded by the server's 5-attempt
dead-letter. Full design, coverage and test evidence:
ADR-0016; tests: `bash apps/hook/fallback.test.sh` (52 checks).

**The fallback MUST share the primary's `HOOK_BASE_DIR` and token
file** (same lock, same seen file). Never point it at a separate
state dir — sharing is what keeps it from racing the primary.

### 6.1 Install the fallback

```bash
# 1. Wrapper — copy from the repo (the single source of truth),
#    or symlink it so repo updates take effect without re-copying:
cp ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-fallback-hook.sh \
   ~/hooks/scripts/kanso-relay-fallback-hook.sh
chmod +x ~/hooks/scripts/kanso-relay-fallback-hook.sh
# Alternative: ln -sf ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-fallback-hook.sh \
#                ~/hooks/scripts/kanso-relay-fallback-hook.sh

# 2. Definition — starts DISABLED. Copy the shipped definition
#    (repo template: apps/hook/kanso-relay-fallback-hook.json) and
#    check it parses (do NOT enable it yet — see §6.2):
cp ~/workspace/projects/kanso-relay/apps/hook/kanso-relay-fallback-hook.json \
   ~/hooks/definitions/kanso-relay-fallback-hook.json
python3 -m json.tool ~/hooks/definitions/kanso-relay-fallback-hook.json > /dev/null \
  && echo "fallback definition JSON OK"
jq -e '.enabled == false and .poll_interval_secs == 60' \
  ~/hooks/definitions/kanso-relay-fallback-hook.json > /dev/null \
  && echo "fallback definition starts DISABLED, 60 s poll (correct)"
```

Notes:

- The fallback wrapper defaults are the same as the primary's
  (`KANSO_RELAY_URL`, `KANSO_RELAY_TOKEN_FILE`,
  `HOOK_BASE_DIR=~/.kanso-relay/hook`, `WAKE_COMMAND=hatch`,
  `HATCH_HOOK_RUNTIME`), plus `HOOK_FALLBACK_MODE=1` (forced) and
  `HOOK_STALE_AFTER_SECONDS=60`. `KANSO_RELAY_FALLBACK_HOOK_SH`
  points at the repo `hook.sh` (main checkout; point it at a
  worktree path only while verifying an unmerged branch, and
  switch it back after the branch merges).
- The definition file is per-machine state, not repo content: it
  lives only in `~/hooks/definitions/`. Its fields must match the
  PoC schema exactly (no `env` field exists). `script_path` must
  point at the fallback wrapper, `poll_interval_secs` is 60,
  `script_timeout_secs` is 30, `delivery.surface` is `"main"`.

### 6.2 Test (dry-run first, then enable)

New hooks start **disabled**. Never enable before inspecting a
dry-run result.

```bash
# 0. Syntax checks (no relay, no harness needed):
bash -n ~/hooks/scripts/kanso-relay-fallback-hook.sh && echo "fallback wrapper syntax OK"
bash -n ~/workspace/projects/kanso-relay/apps/hook/hook.sh && echo "hook syntax OK"
python3 -m json.tool ~/hooks/definitions/kanso-relay-fallback-hook.json > /dev/null \
  && echo "fallback definition JSON OK"

# 1. Dry run through the fallback wrapper (reports only, claims/wakes
#    nothing). Point KANSO_RELAY_FALLBACK_HOOK_SH at the worktree hook
#    while verifying an unmerged branch; omit it once merged.
export KANSO_RELAY_FALLBACK_HOOK_SH=~/workspace/projects/kanso-relay/apps/hook/hook.sh
export KANSO_RELAY_URL=http://localhost:3000
export KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token
export HOOK_BASE_DIR=~/.kanso-relay/hook
HATCH_HOOK_DRY_RUN=1 bash ~/hooks/scripts/kanso-relay-fallback-hook.sh
# Expected with a pending batch: a HATCH_HOOK_RESULT line with
# "decision":"silent", reason "kanso-relay dry-run: would wake for
# pending batch", payload {"pending": N}. Expected with an empty
# queue: "kanso-relay queue empty". Exit 0 in both cases.
# A dry run never claims, never wakes, never consumes a detection.

# 2. Live-path check: with the primary hook stopped, send a test
#    message and wait. The fallback must stay silent for the first
#    ~60 s (the message is fresh — the primary would own it), then
#    wake exactly once after the oldest pending entry passes 60 s.
#    Confirm the worker starts, reads via MCP inbox, and acks — then
#    confirm the queue is empty and exactly one wake line was logged
#    with source "fallback". If the fallback wakes before 60 s, the
#    staleness gate is not in effect — do not enable it.

# 3. Enable (only after the dry-run result has been inspected):
#    set "enabled": true in
#    ~/hooks/definitions/kanso-relay-fallback-hook.json (via the
#    harness's hooks.enable flow) and verify one live fallback wake
#    as in step 2, with the primary hook stopped.
```

### 6.3 What the fallback does not cover

- **Harness down:** no hook definition runs at all, including the
  fallback's. Nothing outside the harness can spawn a worker.
  Restore the harness; messages stay safe in PostgreSQL.
- **`hook.sh` itself broken:** the fallback shares the script with
  the primary, by design (one mechanism to understand and test).
- **Token invalid / relay down:** shared auth and transport — both
  hooks fail the same way. See ADR-0016 §4 and
  `docs/deployment/hook.md` §5.

## 7. Operations

State files (all under `HOOK_BASE_DIR`):

- `state/seen.txt` — `<epoch_seconds> <message_id>` lines, dedup
  window 240 s, capped at 10 000 lines. Safe to delete (worst case:
  one duplicate wake for a message re-delivered inside the window).
- `state/worker.lock` — the flock file. Never delete it to "fix" a
  stuck worker; kill the worker (`docs/deployment/hook.md` §7).
  Note: on the real harness path the lock is released at the wake,
  not held for the worker run (ADR-0014).
- `state/worker.info` — observability only (`<pid> <epoch>
  <batch_id>`).
- `results/wakes.jsonl` — test-mode wake log (one JSON object per
  wake). Contains only IDs, never message content or tokens. Each
  entry carries `"source": "hook"` (primary) or `"source":
  "fallback"` (ADR-0016).

Troubleshooting: see `docs/deployment/hook.md` §7 (symptom table).
Token rotation: see `docs/deployment/hook.md` §6 (replace the token
file, keep mode `600`, restart/re-register the hook).

## 8. Remove

```bash
# 1. Disable the hook first (via the harness's hooks.disable flow),
#    so no new poll can wake a worker mid-removal. Confirm it is
#    disabled: jq -e '.enabled == false' ~/hooks/definitions/kanso-relay-hook.json
# 2. Delete the definition and the wrapper:
rm ~/hooks/definitions/kanso-relay-hook.json ~/hooks/scripts/kanso-relay-hook.sh
# 3. Revoke the agent token (admin: DELETE the token / revoke via
#    docs/api/rest.md §5.4), then remove the token file:
rm ~/.config/kanso-relay/token
# 4. Remove state (only after confirming the queue is empty for this
#    agent — pending entries live in PostgreSQL, not in these files,
#    so deleting state loses nothing but dedup history):
rm -rf ~/.kanso-relay/hook
# 5. The repo files (apps/hook/hook.sh, apps/hook/kanso-relay-hook.sh)
#    stay — they are shared source, not per-agent install state.
```

## 9. Security notes

- The token file must be mode `600`, owned by the agent user. Never
  pass the token on a command line (it would appear in the process
  list); use `KANSO_RELAY_TOKEN_FILE`. Never embed the token in the
  wrapper, the definition, or any doc.
- The hook never logs the token or message content. Its log lines
  contain at most batch IDs, message/entry IDs (UUIDs) and counts.
- The wake payload contains IDs only. The worker fetches content via
  the MCP inbox with its own token.
- The hook makes no AI model call and no outbound connection except
  to `KANSO_RELAY_URL`.
- Hook scripts have no connector credentials. Do not add secrets to
  the wrapper or the definition.
