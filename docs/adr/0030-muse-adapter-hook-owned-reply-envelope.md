# ADR-0030 — Muse adapter: hook-owned reply envelope

- Status: Amended / partly superseded by ADR-0031 (Owner
  direction 2026-12-24; plan PR #92 reviewed by Codex and scope
  confirmed 2026-12-25). The hook-owned envelope, content-and-
  kind-only worker contract and send-fsync-ACK order below
  stand; the sender-DM reply address, routing as a reply
  precondition and "no trusted route, no reply" are replaced by
  ADR-0031's thread reply target, optional reporting routing
  and trust boundary with quarantine disposition.
- Scope: per-agent Muse adapter template `apps/muse-adapter/`
  only. Relay remains transport-only and does not interpret
  `kanso.routing`; ADR-0029 ACK semantics are unchanged.

## Context

A routed assignment could arrive with canonical
`extensions["kanso.routing"]` (`origin_chat_id`, `task_id`,
`report_kind`), wake the receiving agent and be answered quickly,
yet the reply returned as legacy text with empty extensions and
the origin copied into prose. The receiving worker was being
asked to remember and re-attach transport metadata. That is the
wrong boundary: routing is deterministic transport state, while
the agent's job is the work, the reply content and its semantic
kind (`result`, `confirmation`, `urgent`, `owner_decision`).

Local delivery and reply preservation also have different trust
questions. Delivering a report into a local Muse chat requires
the origin to be a known local chat from a trusted sender.
Preserving an assigner's origin for the reply does not: the
origin belongs to the sender, the reply recipient is that same
sender, and the sender's adapter validates the origin again when
the result returns. Requiring the foreign origin in the
receiver's local registry breaks legitimate side-chat routing.

## Decision

1. **Hook owns the envelope.** Claim validates strict
   `kanso.routing` shape and sender trust (`trusted_senders`, or
   an exact `trusted_origins` match), then journals
   `_reply_route` with recipient, `origin_chat_id`, `task_id`,
   default `report_kind=result` and the inbound kind. Malformed
   metadata or an untrusted sender creates no reply route and
   grants no access or authority.
2. **Agent supplies content and kind only.** A worker replies
   through one command:
   `complete --result replied --reply-text <content>
   --report-kind <kind>`. The complete CLI deliberately has no
   recipient, origin, task or chat arguments, and the hook prompt
   forbids calling the routed-send helper for replies or copying
   routing IDs from message content.
3. **Complete sends, then records, then ACKs.** The hook reads
   `_reply_route` from its journal, sends canonical extensions
   with the per-message UUID effect idempotency key, falls back
   to the legacy marker only on the server's explicit
   unknown-extension-key rejection (same key), fsyncs the
   `completed` event, and only then ACKs. `replied` requires
   non-empty reply text and a trusted journaled route; missing
   either, missing sender configuration, or a failed send
   records no completion and ACKs nothing. A send counts as
   successful only when the MCP subprocess exits 0 with a
   strictly valid `send_message` CallToolResult success shape;
   a failed exit code, broken JSON, wrong shape or `isError`
   result is a failed send. Lease redelivery replays the same
   complete and key.
4. **Local delivery stays strict.** `_route` delivery to a local
   chat still requires a known origin and trusted sender;
   `result` is delivered via `chat.send_message` and never
   swallowed as confirmation; silent is only strict confirmation;
   urgent/owner-decision follows the configured main-chat rule;
   new local topics reuse/create a per-agent chat, never main by
   default. Assigned work with a foreign origin and a valid
   `_reply_route` is processed by the woken worker instead of
   creating a local chat for someone else's origin.

## Consequences

- Agents cannot forget or mistype origin/task metadata, choose
  the wrong chat, or silently downgrade a routed reply to legacy
  text. The only semantic choice left to the agent is report
  kind, with `result` as the safe default.
- A crash after the reply send but before completion replays
  complete with the same effect key, so downstream dedupe bounds
  duplicates exactly as ADR-0029 requires. A crash before the
  send redelivers with no reply sent and no ACK.
- The template ships the standard `mcp_client.py`; config and
  the installer default `KANSO_RELAY_MCP_CLIENT` to its absolute
  template path (`--mcp-client` overrides). A missing/invalid
  client or token file fails closed without ACK rather than
  falling back to an agent-sent legacy reply.
- Trust configuration becomes explicit per direction: an agent
  that accepts assignments trusts the assigner in
  `trusted_senders`; an agent that receives results trusts the
  reporter and knows its own origin chats locally.
- Enablement is proven by the runtime scheduler, not the
  definition file: enable only via the Muse hooks tool (a
  hand-edited `enabled:true` does not register — observed
  2026-12-24), then `install.py --verify-enabled` must show a
  poll-schedule entry matching the definition and a fresh hook
  log line before the hook is considered enabled or any v1
  hook is disabled.

## Alternatives considered

- **Prompt the agent to call `send_routed.py` with IDs:** rejected;
  it keeps deterministic transport state in model memory and was
  the observed failure mode.
- **Require foreign origins in every receiver registry:** rejected;
  it couples every agent to every sender chat and still leaves
  reply construction to the agent.
- **Teach Relay to route into Muse chats:** rejected; Relay is
  transport-only, stores/forwards extensions, and Muse chat
  delivery is client-side policy.
