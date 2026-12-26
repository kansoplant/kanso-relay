# Muse adapter — hook/wake v2 + routing template

A per-agent Muse-side adapter for KANSO Relay. Detect-only hook,
claim-journal-process-ACK worker, auto lease renewal, two-layer
thread reply (ADR-0031) and chat routing via the `kanso.routing`
envelope extension. Relay owns the conversation layer — a reply
goes into the exact originating thread, direct or group, legacy
included — while the hook owns wake/claim/journal/ACK and carries
routing only as a reporting hint. Agents supply work, reply
content and a semantic report kind, never recipient/origin/task/
thread/trust fields.
Nothing here
is agent-specific: URL, per-agent token file, state directory and
main chat all come from configuration. No `package.json`; this is
a template directory, not a pnpm workspace.

## Delivery rule (owner chốt)

**ACK only after durable processing.** A message is ACKed only
after its effect is recorded durably, with two immediate-ACK
exceptions: confirmation / no-effect messages, and duplicates
already completed in the journal. Quarantine of an untrusted
sender is not an exception: metadata-only claim fsync (no ACK
yet), disposition reported to Relay, terminal fsync, then ACK.
While processing, the lease is
auto-renewed. Delivery is at-least-once; processing is idempotent
via the journal plus a per-message effect idempotency key
(deterministic UUIDv5 — Relay MCP requires a UUID
`idempotencyKey`). Exactly-once is never claimed. See ADR-0029.

```
hook-v2.sh (poll)         worker (woken)
  GET /queue?pending        claim_journal_ack.py claim
  detect-only, flock,   ──►   claim -> journal (fsync) -> renewer starts
  atomic wake record,         confirmation/completed dup -> ACK now
  stale-PID recovery          process new_messages (heartbeat)
                              complete --message-id: journal fsync -> ACK
                              drain: pending_after>0 -> claim again (≤5)
```

Crash windows, all covered by stub tests:

| Crash point | Result |
|---|---|
| after claim, before journal | lease expires, redelivery, no effect yet |
| after journal, before effect | resumed from journal on redelivery |
| after effect, before complete | replay with same `_effect_idempotency_key`; downstream dedupes — at most one re-attempt per crash window |
| after complete fsync, before ACK | redelivery ACKs immediately, no re-effect |
| lease lost during processing | complete ACK lands in `missing`; redelivery ACKs the completed duplicate |
| torn journal tail | ignored; that event was never durable nor ACKed |

## Components

- **`hook-v2.sh`** — detect-only, never claims. Decide-and-record
  runs under `flock`; coalesce state is tmp+rename+fsync *before*
  wake, so polls cannot double-wake one set and a crash only
  delays the next wake by the coalesce window (messages stay
  pending). Defers only while the busy marker's PID is alive AND
  its heartbeat is fresh; a dead PID / stale heartbeat clears the
  marker, **rechecks the queue**, and recovery-wakes immediately
  ignoring coalesce. Wake payload and logs carry counts, result
  enums, timings and bounded IDs only. Dry-run writes no state.
  Token file must be regular mode 600; the token never reaches
  argv or logs.
- **`claim_journal_ack.py`** — `claim` / `complete` / `heartbeat`
  / `status` / `compact`. Claim derives trust from the
  authenticated sender against the local trusted-sender list
  (registry `trusted_senders` / `trusted_origins` — this agent's
  security settings; `trusted_confirmation_senders` only silences
  bare confirmations, never substantive work;
  routing metadata never creates trust, the worker cannot override
  it), journals every trusted message (fsync) with its route
  decision, `_reply_target` and effect key, starts the renewer,
  and ACKs only confirmation/no-effect, completed duplicates and
  durably quarantined messages. Complete fsyncs the `completed`
  event first, then ACKs that one entry, clears busy when the
  batch drains, and reports `pending_after` (detect-only) for
  bounded drain/recheck. Populate `trusted_senders` before
  enabling: an empty list trusts nobody and quarantines everyone
  (fail closed, visible on Monitor, never silent).
- **`disposition.py`** — quarantine/reject for untrusted senders:
  never handed to the worker, never answered, never delivered to
  a private route/main/local chat, never silent no-effect. Claim
  fsyncs a metadata-only record (no body/parts/attachments/routing
  content) without ACKing, reports the disposition metadata-only
  to Relay (`POST /messages/:id/disposition`, recipient from the
  token, idempotent per message+recipient) for the Monitor label,
  fsyncs the terminal `completed` record, and only then ACKs.
  Report or fsync failure ACKs nothing; redelivery retries the
  same disposition without a duplicate Monitor label. Terminal
  records compact into content-free tombstones (30 days / newest
  1,000 by default); non-terminal records are never pruned.
- **`renewer.py`** — detached heartbeat: `POST /queue/renew`
  every `KANSO_RENEW_INTERVAL_SECS` (100) up to `KANSO_RENEW_MAX`
  (9, under the server cap of 10). Stops fail-safe when the batch
  is done, worker progress is stale beyond
  `KANSO_PROGRESS_TTL_SECS` (1200), a renew fails, or the budget
  ends — the lease then expires and the batch redelivers. It
  never ACKs.
- **`route.py`** — trust derivation, reply target and local
  delivery classification. An untrusted sender classifies as
  `quarantine` before anything else. For trusted senders,
  `kanso.routing` and the legacy origin marker are still
  **untrusted sender input**, honoured only with strict shape
  (exactly `{origin_chat_id, task_id, report_kind}`, UUID origin,
  bounded task id, known report kind), an origin chat known in
  the local registry, and a trusted sender (`trusted_senders` or
  a matching `trusted_origins` entry). Otherwise ignored entirely
  — never delivered to the supplied id, never silenced by it —
  with a bounded `routing_warning`, falling through to strict
  trusted confirmation → registered outbound origin → urgent to
  main → known route → `reuse_or_create` (never main by
  default). Confirmation is silent/no-effect ONLY as a whole
  bare phrase ("received", "đã nhận, cảm ơn"; text parts only)
  from a sender in registry `trusted_confirmation_senders`
  (empty by default), or trusted confirmation metadata with
  strict text. "OK, please deploy the fix" is work, never
  silenced or ACKed as no-effect. Group classification (plan
  5.3): with server-stamped `threadKind: "group"` and no
  honoured routing, a strict bare confirmation from any trusted
  sender is silent; actionable content (anything that is not a
  strict bare confirmation) goes only to that agent's private
  coordination route — registry `routes` entry for the agent
  (see `registry.example.json`), else reuse-or-create its own
  chat — never main, and a private entry pointing at
  `main_chat_id` is skipped; urgent/owner-decision content goes
  to main ahead of the private route. Fake routing never
  delivers to its claimed origin and never silences. DMs and
  payloads without `threadKind` keep the previous
  classification exactly, with no guessing.
- **`reply_flow.py` / `send_routed.py`** — hook-internal reply
  envelope flow plus strict routed sending via the MCP client.
  Workers do not call `send_routed.py` for replies and never pass
  origin/task/recipient/thread. `send_routed.py` remains the
  originating-side helper for assigning routed work. A reply
  addresses `thread:<thread_id>` (exact originating DM/group
  thread), carries `kanso.routing` extensions only when trusted
  routing was journaled, and always sets `replyToMessageId`;
  missing/malformed routing is dropped with a warning and never
  blocks the thread reply. Slots claimed by the old adapter hold
  the legacy `reply_route` shape and complete through the dual
  reader (sender-DM reply) for one transitional version. In a
  group only the assigned agent replies; others complete
  no-effect and nobody sends manually outside `complete`.
  Fallback to the legacy marker (same idempotency key, may lose
  `replyToMessageId`) happens only on the server's explicit
  unknown-extension-key rejection; any other error is reported
  without resending. `complete --result replied` requires
  non-empty reply text AND a valid journaled reply target —
  missing either never completes or ACKs. A reply
  counts as sent only when the MCP subprocess exits 0 with a
  strictly valid `send_message` CallToolResult success shape
  (one text block holding the `SendMessageResponse` JSON, no
  `isError`); a failed exit code, broken JSON, wrong shape or
  `isError` result never completes or ACKs.
- **`mcp_client.py`** — the standard Relay MCP client shipped in
  this template, so no agent has to locate or supply its own.
  Interface: `--token-file <file> call-tool --name send_message
  --args '<json>'` (plus `list-tools`). Endpoint is
  `$KANSO_RELAY_URL/mcp`; arguments forward verbatim, so canonical
  `schemaVersion`/`parts`/`extensions` reach the server
  unchanged. The token is read only from a regular owned
  mode-600 token file and never reaches argv, stdout, stderr or
  logs; redirects are refused and failures are fail-closed
  bounded codes with no replay.
- **`install.py`** — per-agent installer (below).
- **`ping_plan.py`** — bounded real-ping plan, dry-run only.
- **`adapter_state.py` / `config.py`** — journal/metrics/busy
  state and whitelisted env config. Metrics lines carry counts,
  timings, a result enum and bounded IDs (≤20) — never content,
  tokens or free-text errors.

## Configuration

Environment wins over the env file (parsed as whitelisted
`KEY=VALUE`, never executed; default
`~/.config/kanso-relay/muse-adapter.env`, per-agent installs use
`~/.config/kanso-relay/<agent>/muse-adapter.env`).

| Variable | Default | Meaning |
|---|---|---|
| `KANSO_ADAPTER_AGENT` | — | this agent's handle |
| `KANSO_RELAY_URL` | `http://localhost:3000` | Relay base URL |
| `KANSO_RELAY_TOKEN_FILE` | `~/.config/kanso-relay/token` | per-agent mode-600 token file |
| `KANSO_ADAPTER_STATE_DIR` | `~/.kanso-relay/muse-adapter` | hook state, busy, journal, metrics, registry |
| `KANSO_MAIN_CHAT_ID` | — | urgent / owner-decision chat |
| `KANSO_ROUTING_REGISTRY` | `$STATE_DIR/registry.json` | routing registry |
| `KANSO_RELAY_MCP_CLIENT` | `mcp_client.py` beside `config.py` (absolute) | MCP client CLI for hook-owned replies / routed sends; installer writes the absolute template path |
| `KANSO_HOOK_COALESCE_SECS` | `180` | same-set wake cooldown |
| `KANSO_HOOK_BUSY_TTL_SECS` | `600` | busy heartbeat freshness |
| `KANSO_HOOK_QUEUE_LIMIT` | `100` | pending page size |
| `KANSO_HOOK_CURL_TIMEOUT_SECS` | `5` | hook queue-read timeout |
| `KANSO_RENEW_INTERVAL_SECS` | `100` | lease renew interval (lease 300 s) |
| `KANSO_RENEW_MAX` | `9` | renew budget per claim (server cap 10) |
| `KANSO_PROGRESS_TTL_SECS` | `1200` | no-progress stop for renewer |
| `KANSO_CLAIM_MAX_BATCHES` | `5` | drain bound per worker run |
| `KANSO_JOURNAL_RETENTION_DAYS` | `30` | completed tombstone age bound |
| `KANSO_JOURNAL_MAX_COMPLETED` | `1000` | completed tombstone count bound |
| `KANSO_JOURNAL_COMPACT_LINES` | `2000` | auto-compact line threshold |
| `KANSO_JOURNAL_COMPACT_BYTES` | `8388608` | auto-compact byte threshold |

The token never goes in the env file, registry or repo.
`journal.jsonl` holds full message content only while a message
is incomplete (state dir mode `700`). Compaction — automatic at
claim past the line/byte thresholds, or
`claim_journal_ack.py compact` (no network/token) — atomically
rewrites it: incomplete entries keep full content for resume,
completed entries become content-free tombstones bounded by
`KANSO_JOURNAL_RETENTION_DAYS` / `KANSO_JOURNAL_MAX_COMPLETED`,
torn lines drop. Dedupe therefore has an explicit finite
window; the UUID effect key still dedupes downstream replays.

## Install (per agent, starts disabled)

```bash
ADAPTER="$PWD/apps/muse-adapter"
python3 "$ADAPTER/install.py" --agent muse-peter \
  --token-file ~/.config/kanso-relay/token-muse-peter \
  --url https://relay.example.com --main-chat-id <uuid> --dry-run
python3 "$ADAPTER/install.py" --agent muse-peter \
  --token-file ~/.config/kanso-relay/token-muse-peter \
  --url https://relay.example.com --main-chat-id <uuid> \
  --apply --verify-token
```

The installer writes `KANSO_RELAY_MCP_CLIENT` as the absolute
path of the template `mcp_client.py` under `--adapter-dir`
(`--mcp-client` overrides it), so hook-owned replies work out of
the box. Dry-run writes nothing, reads no token content, makes
no network call — no claim, no wake. Apply refuses a token file that is not
a regular owned mode-600 file, or one already referenced by
another agent; `--verify-token` does one `GET /me` (no claim/wake)
and checks the handle matches the agent. Files land per agent:
env + manifest under `~/.config/kanso-relay/<agent>/`, state dir
`~/.kanso-relay/<agent>/muse-adapter` (700) with a seeded
registry, wrapper `~/hooks/scripts/kanso-relay-hook-v2-<agent>.sh`,
definition `~/hooks/definitions/kanso-relay-hook-v2-<agent>.json`
with `"enabled": false`. Then edit the registry
(`trusted_senders` / `trusted_origins` / routes), dry-run the
hook, and run `claim` once against an empty queue.

### Enable (scheduler registration is the proof, not the file)

Enabling is a separate owner decision, one agent at a time.
Enable **only through the Muse hooks tool/UI (`hooks.enable`)**
— never by hand-editing `"enabled": true` in the definition
JSON. A hand-edited definition does not register with the
runtime scheduler: observed 2026-12-24, definition, script,
symlink and env were all correct yet `poll-schedule` held only
the v1 hook and no v2 log line ever appeared, so v2 never
polled. Immediately after enabling, prove registration and a
real run:

```bash
python3 "$ADAPTER/install.py" --agent muse-peter \
  --token-file ~/.config/kanso-relay/token-muse-peter \
  --main-chat-id <uuid> --verify-enabled --wait-secs 60
```

Pass requires all of: definition enabled, a
`~/hooks/runtime/poll-schedule/kanso-relay-hook-v2-<agent>.json`
entry whose `definition_updated_at_ms` matches the definition
(the scheduler registered *this* definition), a current
schedule time, and a fresh `~/hooks/logs/kanso-relay-hook-v2-<agent>.jsonl`
line started at/after the enable. If verification fails —
including a definition that already says `enabled` with no
schedule entry or no fresh log — disable then re-enable via
the hooks tool to force scheduler re-registration/reload, then
re-run `--verify-enabled`. If it still fails, report the
problems list and roll back; never conclude enablement from
the definition file alone. Only after v2 verifies, disable any
v1 hook for the same agent (also via the hooks tool), so
polling is never left with neither hook registered.

## Rollback (verified)

```bash
python3 "$ADAPTER/install.py" --agent muse-peter \
  --token-file ~/.config/kanso-relay/token-muse-peter \
  --main-chat-id <uuid> --rollback
```

Rollback restores backed-up files, removes created ones, verifies
hashes against the install manifest, and prints the report
(exit 1 on any mismatch). It never deletes the state dir or
`journal.jsonl` — the dedupe record stays, so a claimed-but-not-
ACKed batch requeues on lease expiry and resumes/dedupes on
redelivery. To stop wakes without uninstalling, set
`"enabled": false` in the definition; pending stays pending.

## Bounded real-ping plan (Peter / Ethan / Tony)

After merge + trial deploy + per-agent install (disabled) +
owner approval to enable one agent at a time:

```bash
python3 "$ADAPTER/ping_plan.py" --dry-run --run-id <id>
```

One confirmation ping per agent (`muse-peter`, `muse-ethan`,
`muse-tony`), enabled one at a time and disabled again, with
queue snapshots before/after. Pass means: ping journaled,
no-effect completed, ACKed immediately, no chat woken, pending/
claimed back to the before snapshot, **dead-letter delta 0, zero
queue residue**. Any deviation stops the plan with all
definitions left disabled. This template ships the plan only;
nothing here enables an agent.

## Tests

Stubbed Relay/MCP; no server, network or token.

```bash
cd apps/muse-adapter
python3 -m unittest discover -s tests -v
bash tests/hook.test.sh                    # 16 checks
```

Also wired into CI: `pnpm test:muse-adapter` in the Ubuntu job
(POSIX adapter; the Windows job stays deploy-CLI only).

Covered: hook-owned thread reply through complete (DM/group,
legacy and routed, agent supplies content/kind only, no routing
CLI args), bad routing dropped with warning while the thread
reply still lands, `replyToMessageId` on every reply, dual-reader
legacy journal slots, quarantine order (claim fsync without ACK,
disposition report, terminal fsync, ACK), report/terminal-fsync
failure never ACKs and redelivery dedupes, worker cannot complete
or override trust, metadata-only quarantine records and tombstone
prune, foreign origin preserved for a trusted assigner, reply
failure/missing text/missing thread target never ACKs, MCP subprocess non-zero exit / broken JSON / wrong
CallToolResult shape / `isError` never completes or ACKs,
enable verification refusing hand-edited `enabled:true` without
scheduler poll-schedule registration and a fresh hook log,
fallback/replay
same effect key, ACK-only-after-durable-complete, strict trusted
confirmation immediate ACK ("OK, please deploy" never silent),
UUIDv5 effect keys, journal compaction/retention tombstones,
untrusted routing never silences/ACKs, every crash window
above, renewer done/progress-stale/failure/budget, strict
`kanso.routing` validation and trust, metrics without content,
installer dry-run/mode-600/shared-token/apply/rollback-verified
and default absolute MCP-client path, MCP client CLI/canonical-
extensions forwarding/token-never-printed/fail-closed token and
args,
ping-plan bounds, hook empty/busy-live-PID/dead-PID-recovery/
stale-heartbeat/coalesce/unreachable/insecure-token/dry-run.
