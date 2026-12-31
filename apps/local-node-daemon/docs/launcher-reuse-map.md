# Production launcher + AgentWorkforce reuse map

Owner direction (2027-01-01): AgentWorkforce has already proven the
local delivery path, so reuse it as much as licence/architecture
allow instead of reinventing it. KANSO keeps server, queue,
identity, audit, admission, journal and ACK as the sole authority
and writes only the thin adapter still needed. The daemon replaces
the flawed local watcher mechanism once it runs and proves itself;
old and new do not run in parallel indefinitely.

This document is the reuse map required by the launcher plan v3:
every seam, what is reused (pinned revision + licence), what is a
KANSO thin wrapper, what is KANSO-only, and why.

## Honesty note: what is and is not reused in this PR

No AgentWorkforce code is vendored, depended on, linked or shipped
by this PR, and no BUSL-1.1 code is copied. The pinned upstream
crate (`AgentWorkforce/relay` at
`6c500d5f3b5f1407c476ad84a647087d1840c73a`,
`default-features=false`) pulls Relaycast into its build graph even
with default features off. Relaycast at the reviewed revision
`a7433eb2` is Apache-2.0 (the Relaycast Rust SDK files are declared
Apache-2.0 at that pin), so excluding it is an
architectural/provenance boundary, not a licence bar: KANSO Relay
owns queue, admission, claim, journal and ACK, and no second
message server/queue may enter the daemon artifact (ADR-0045, see
`../NOTICE`).

What is reused is the proven behaviour and protocol shape of the
allowlisted seam (`src/codex-b/contract.mjs` `SEAM_ALLOWLIST`),
reimplemented dependency-free in `native/kanso-native-helper`
against the public Codex app-server protocol and Win32, under a
thin KANSO wrapper. If a future qualification can vendor the
Apache-2.0 upstream parts without the Relaycast build graph, the
direct native transport slots in behind the same
`HelperNativeTransport` port and this map plus `../NOTICE` must be
updated in that change. Until then, claiming direct code reuse
would be false, and preflight fails closed wherever native
observation is unavailable (for example `env_provenance_unknown`).

## Reuse map

| Seam | Reused / wrapper / KANSO-only | Pin + licence | Reason |
| --- | --- | --- | --- |
| Existing-session delivery: `loaded_threads`, `read_one`, `send_if_loaded` with `Hide::Never`, rollout `recorded/idle/hidden_waiting/approval_pending`, exact process/thread/home verify | Behaviour reused; KANSO reimplementation in `kanso-native-helper`, thin wrapper `src/codex-seam/helper-transport.mjs` | `AgentWorkforce/relay` `6c500d5f3b5f1407c476ad84a647087d1840c73a`, Apache-2.0 parts; Relaycast Rust SDK `a7433eb2` Apache-2.0, excluded architecturally | Proven local delivery path; crate build graph pulls Relaycast (second queue/server) which KANSO must not ship. Denylisted upstream capabilities (serve, core, cloudClient, relaycastClient, plugins, telemetry, fleet, steer, queueSend, autoAcceptApproval) are never instantiated. |
| Launcher shape: config schema, dependency builder, composition wiring | KANSO thin wrapper (`src/launcher/`) | — | Upstream launcher/serve shape is denylisted (it owns its own queue); KANSO config must pin registration/binding/helper hash and fail closed. Only the shape (one builder, config-driven wiring) is followed. |
| Preflight / dry-run + evidence | KANSO-only | — | Capability-limited observation with KANSO blocker codes and hash-only evidence has no upstream equivalent; upstream has no KANSO fence/outstanding semantics. |
| Windows durability: LockFileEx single-writer, ACL inspection, anchor publication | KANSO-only helper primitives (`src/durability/`, helper `windows*.rs`) | — | No allowlisted upstream seam covers Win32 durability for the KANSO journal; custom helper justified here. |
| Pool lease/quota authority | KANSO-only observe wire client (`src/launcher/pool-observe-client.mjs`) | — | Upstream fleet/account selection is denylisted; KANSO Pool is the sole eligibility/lease owner and the daemon only observes, never acquires/renews/releases. |
| Registration cache, credential references (env name / DPAPI file) | KANSO-only | — | Server record is source of truth; successor binding needs separate Owner approval, no inheritance. |
| Server, queue, identity, audit, admission, journal, claim, ACK | KANSO-only authority | — | The whole point of the boundary: AgentWorkforce never becomes a second authority. |

Attribution for the Apache-2.0 behaviour reference is retained in
`../NOTICE`. Before the helper artifact is distributed or run
outside qualification, that NOTICE must carry the full Apache-2.0
licence text and dependency inventory (currently zero Cargo
dependencies).

## Launcher contract summary

- Config: `composition.launcher` with `schemaVersion: 1`
  (`config/launcher-config.schema.json` is the contract; unknown
  version/key fails closed `config_schema_unsupported`,
  `REPLACE_*` placeholders rejected, secrets by reference only).
  The same schema and the single builder
  (`src/launcher/builder.mjs`) serve `run` and `preflight`.
- `preflight --config <file> [--evidence <file>]
  [--approve-outstanding-check-write]` is capability-limited: the
  builder's observe capability exposes only health, mailbox-fence
  status and outstanding-check — no claim/submit/ACK/fence/CAS/
  recovery port exists to call. The journal is scanned read-only;
  the only local write is the evidence JSON. Exit codes: 0
  pre-fence ready, 2 blocker list, 3 config invalid.
  `exactRunReady` is always `not_evaluated` in preflight evidence.
- Outstanding-check may write server-side registration/journal-
  anchor metadata, so it is a disclosed write: at most once, only
  after every other check passes, only when the approval flag
  names it, with request/response hashes in evidence. Otherwise
  blocker `outstanding_check_write_not_approved`.
- Native readiness comes from observed target process/session
  facts, not config-declared values. `envProvenance=unknown` is
  blocker `env_provenance_unknown` with no waiver.
- A retired predecessor binding (tk11) with an unapproved
  successor (tk5) reports `binding_changed`; fixtures only, no
  credential/registration inheritance, no silent rebind.
- Pool observe wire contract: `GET {endpoint}/pool/observe?
  registrationId=<uuid>` returning the schema validated in
  `pool-observe-client.mjs`. If the Pool service does not
  implement that surface yet, preflight fails closed
  (`pool_unavailable` / `pool_response_invalid`); the daemon never
  substitutes an in-memory Pool and never calls
  acquire/renew/release.
- Provisioning (state root, journal/anchor, registration cache,
  successor binding), merge, deploy, Windows dry-run execution,
  exact-run and cutover each remain separately approved steps.
