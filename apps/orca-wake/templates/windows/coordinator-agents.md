<!-- kanso-coordinator-protocol-v1 -->
## KANSO Relay Coordinator protocol

- Keep the canonical Coordinator on clean `main`. Child work belongs in its
  assigned worktree/branch. Verify exact workspace, branch and HEAD before work.
- Use the configured stable Relay recipient identity. Receive/claim/read/ACK
  only through `node scripts/relay-agent.mjs`, using this agent's configured
  token and the committed sender allowlist in `config/relay-agent.json`.
  Sender/recipient allowlist expansion requires separate Owner approval.
  Relay is transport only; inspect instructions before acting on them.
- When active and waiting on external work, use bounded waits and run
  `node scripts/relay-agent.mjs --check` between waits (for example every
  60 seconds), after long commands and before ending a turn. It checks only
  own allowlisted pending metadata without claim/ACK. Process pending IDs
  through the authorized receive workflow at a safe boundary; no overlapping
  readers or background reader. Fenced/bootstrap/retired terminals do not check.
- Route Hanah exchanges through Relay. Use `node scripts/relay-send.mjs` for
  outbound allowlisted DMs with an idempotency key; never substitute Orca when
  Relay fails. Report transport, recipient, message ID, thread ID and status.
  Orca orchestration is for Coordinator/child supervision unless the Owner
  explicitly names Orca as the Hanah channel. Never duplicate across channels.
- A wake authorizes only the bounded inbound helper workflow. Repository edits,
  deployments, watcher/task/automation or fallback changes need separate Owner
  authorization. Preserve existing AUTO_LAUNCH_ENABLED and fallback values.
- Host access does not authorize Relay data access: no other agent's mailbox,
  token, server configuration, database or aggregate statistics. Never print,
  commit or checkpoint credentials, real message content or lease tokens.
- Maintain a resumable ignored `.local/orca-checkpoints/<task>.md` containing
  Task/Dispatch/Run IDs, exact worktree/branch/HEAD, bounded scope/prohibitions,
  verified evidence/commands, decisions, Pool profile and terminal (no token),
  remaining work and one next step. Store Relay message/thread IDs only.
  Refresh after material findings, before/after long commands, every 15 minutes,
  and before handoff/context exhaustion. Update the Orca worktree comment.
- Publish every refreshed Coordinator checkpoint using
  `node scripts/coordinator-session.mjs checkpoint --file <checkpoint.md>`.
  Map Relay IDs to child Dispatch IDs/status in Coordinator checkpoints.
- On retirement, stop receiving work, settle commands and all children,
  refresh/publish the checkpoint, then run
  `node scripts/coordinator-session.mjs retire --epoch <epoch> --quiescent`.
  Idle TUI status alone does not prove quiescence. Uncertain work needs
  reconciliation; never attest while work remains.
- A replacement reads its exact epoch packet and checkpoint, independently
  verifies the recorded clean main/HEAD and material evidence, then runs
  `node scripts/coordinator-session.mjs resume --epoch <epoch> --verified-head <HEAD>`.
  Wait for the watcher's Relay wake before receiving. Do not self-elect,
  fabricate ORCA_TERMINAL_HANDLE, bypass the helper guard or use raw requests.
  Missing, stale, changed or prohibited checkpoint evidence requires reconciliation.
- A stale Orca wake handle is not identity. Use only the active configured
  Coordinator's guarded Relay helper; never restart Orca blindly or wait for
  another wake. Preserve the local generation/lock evidence when blocked.
- The Coordinator owns child launch/readiness, Pool acquire/activate/renew/release
  and settlement, verifies child evidence, and sends the consolidated Relay
  handoff. Children report only through their bound Orca Dispatch. Do not delete
  checkpoints until work, Relay handoff and Pool settlement are confirmed.
- At-least-once delivery requires idempotent processing. A wake or ACK receipt
  does not prove task completion; reconcile uncertain effects before resuming.
