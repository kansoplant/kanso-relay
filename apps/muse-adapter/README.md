# Muse adapter — hook/wake v2 + routing template

A per-agent Muse-side adapter for KANSO Relay, generalised from the
live Hanah trial (`kanso-relay-hook-2.sh`, `claim_journal_ack.py`,
`message-routing/{route,send_routed}.py`). It replaces the v1 pattern
in `apps/hook/` (hook claims, worker races the 300 s lease) with a
detect-only hook plus a claim-journal-ack worker step, and adds
chat routing via the `kanso.routing` envelope extension.

Nothing here is agent-specific: URL, token file, state directory and
main chat all come from configuration. There is no `package.json`;
this is a template directory, not a pnpm workspace.

## How it works

```
hook-v2.sh (poll)          worker (woken)              chats
  GET /queue?pending  ──►    claim_journal_ack.py
  detect-only,               1. flock + busy marker
  never claims               2. POST /queue/claim
  coalesce same set          3. journal new msgs (fsync, dedupe)
  defer while busy           4. POST /queue/ack immediately
                             5. route each new msg ──►  deliver / silent /
                                                         reuse_or_create
```

- **Detect-only hook.** `hook-v2.sh` only reads the pending queue.
  Pending entries stay pending — no lease is burned while a wake is
  queued, coalesced or deferred. One wake per pending set inside
  `KANSO_HOOK_COALESCE_SECS` (default 180); while the worker busy
  marker is fresher than `KANSO_HOOK_BUSY_TTL_SECS` (default 600)
  the hook stays silent. The wake payload carries IDs and count
  only, never message content.
- **Claim-journal-ack.** The worker runs `claim_journal_ack.py`
  first. It claims, appends every not-seen-before message to
  `journal.jsonl` with `fsync`, then ACKs the whole batch at once.
  Processing happens afterwards from the journal, so a slow turn
  cannot burn the lease. Delivery is at-least-once; dedupe by
  message id against the journal makes processing idempotent. A
  `flock` keeps two workers from claiming concurrently, and every
  run appends counts plus claim/journal/ack timings to
  `metrics.jsonl` (errors record only the exception class).
- **Routing.** `route.py` decides per message, first match wins:
  `extensions["kanso.routing"].origin_chat_id` (with
  `report_kind=confirmation` routed silent), then a legacy
  `origin_chat_id=<uuid>` text marker, then the latest registered
  outbound origin, then confirmation-only text (silent), then
  urgent/owner-decision text (main chat), then a known per-agent
  registry route, otherwise `reuse_or_create` — reuse the per-agent
  topic chat or create one. New work never lands in the main chat
  by default.
- **Sending routed replies.** `send_routed.py` sends through the
  agent's MCP client so the message carries
  `extensions: {"kanso.routing": {origin_chat_id, task_id,
  report_kind}}`. Only if the server rejects the extension key
  itself (older Relay without `kanso.routing` registered) does it
  resend once as legacy text with an `origin_chat_id` marker
  (`fallback=true`); any other error is reported without resending,
  so an ambiguous failure never duplicates a send.

## Configuration

Environment variables win over the env file
(`KANSO_ADAPTER_ENV_FILE`, default
`~/.config/kanso-relay/muse-adapter.env`; copy
`muse-adapter.env.example`). The env file is parsed as whitelisted
`KEY=VALUE` lines and never executed. A hook definition cannot
carry environment variables, which is why the env file exists: the
hook and the worker it wakes resolve identical values.

| Variable | Default | Meaning |
|---|---|---|
| `KANSO_RELAY_URL` | `http://localhost:3000` | Relay base URL |
| `KANSO_RELAY_TOKEN_FILE` | `~/.config/kanso-relay/token` | mode-600 file holding the agent Bearer token |
| `KANSO_ADAPTER_STATE_DIR` | `~/.kanso-relay/muse-adapter` | hook state, busy marker, journal, metrics, registry |
| `KANSO_MAIN_CHAT_ID` | — | chat for urgent / owner-decision messages |
| `KANSO_ROUTING_REGISTRY` | `$STATE_DIR/registry.json` | routing registry (see `registry.example.json`) |
| `KANSO_RELAY_MCP_CLIENT` | — | MCP client CLI used by `send_routed.py` |
| `KANSO_HOOK_COALESCE_SECS` | `180` | same-set wake cooldown |
| `KANSO_HOOK_BUSY_TTL_SECS` | `600` | busy-marker freshness window |
| `KANSO_HOOK_QUEUE_LIMIT` | `100` | pending page size the hook reads |
| `KANSO_HOOK_CURL_TIMEOUT_SECS` | `5` | hook queue-read timeout |

The token never goes in the env file, the registry or this repo.
`journal.jsonl` holds full message content: keep the state
directory mode `700` and treat the journal as sensitive operational
data with your own retention rule.

## Install (per agent)

Starts disabled; enable only after a dry run is inspected.

```bash
ADAPTER="$PWD/apps/muse-adapter"          # this directory, in a checkout
mkdir -p ~/.config/kanso-relay ~/.kanso-relay/muse-adapter ~/hooks/scripts ~/hooks/definitions
chmod 700 ~/.kanso-relay/muse-adapter
cp "$ADAPTER/muse-adapter.env.example" ~/.config/kanso-relay/muse-adapter.env
$EDITOR ~/.config/kanso-relay/muse-adapter.env   # URL, token file, main chat
cp "$ADAPTER/registry.example.json" ~/.kanso-relay/muse-adapter/registry.json
$EDITOR ~/.kanso-relay/muse-adapter/registry.json
ln -sf "$ADAPTER/hook-v2.sh" ~/hooks/scripts/kanso-relay-hook-v2.sh
cp "$ADAPTER/kanso-relay-hook-v2.json" ~/hooks/definitions/
$EDITOR ~/hooks/definitions/kanso-relay-hook-v2.json  # replace <ADAPTER_DIR>
```

Then dry-run the hook (`HATCH_HOOK_DRY_RUN=1` writes no state) and
check the decision, run `claim_journal_ack.py` once by hand against
an empty queue (expect `new_messages: []`), and only then set
`"enabled": true` in the definition. If a v1 hook from `apps/hook/`
is still enabled for the same agent, disable it first — two hooks
waking workers for one queue defeats coalescing (the worker lock
still prevents double-claiming).

## Rollback

1. Set `"enabled": false` in
   `~/hooks/definitions/kanso-relay-hook-v2.json` (or remove the
   definition and the `~/hooks/scripts/` symlink). Wakes stop
   immediately; nothing needs to drain because the hook never
   claimed anything — pending entries simply stay pending.
2. Re-enable the previous hook definition if rolling back to v1.
3. Keep the state directory. In particular **do not delete
   `journal.jsonl`**: it is the dedupe record, and deleting it makes
   any redelivered batch look new again. A batch claimed but not
   ACKed when rollback happened requeues when its lease expires and
   is deduplicated against the journal on redelivery.
4. The env file and registry can stay in place; they are inert
   while no hook or worker reads them.

## Tests

No Relay server, network or token is needed; the queue/claim/ack
and MCP calls are stubbed.

```bash
cd apps/muse-adapter
python3 -m unittest discover -s tests -v
bash tests/hook.test.sh
```

Covered: routing precedence (extensions, confirmation, marker,
outbound origin, urgent-to-main, known route, reuse-or-create,
missing registry/main chat), claim-journal-ack dedupe across runs,
ACK-after-journal ordering, failure-before-ACK leaving the batch
for redelivery, metrics lines, routed-send payload and
extension-rejection-only fallback, and the hook's empty / busy /
coalesce / unreachable / dry-run decisions.
