# ADR-0031 — Two-layer thread reply and trust boundary

- Status: Accepted (Owner direction 2026-12-24; plan PR #92
  approved by Codex, then Owner anh Trần confirmed in the main
  chat at 20:50 ICT on 2026-12-25: “Chốt phạm vi và cho đội
  code từng phần” — scope confirmed and the team authorised to
  implement slice by slice; this is the gate evidence for this
  slice). This ADR records the decision; implementation
  follows in the plan's later slices and is not merged,
  deployed or enabled by this ADR.
- Scope: Relay conversation addressing and Monitor disposition
  projection, plus the per-agent Muse adapter in
  `apps/muse-adapter/`. ADR-0029 ACK semantics are unchanged.
  Relay remains transport-only and does not interpret
  `kanso.routing` or decide local trust.

## Context

ADR-0030 made the Muse hook own the reply envelope, but the
journaled reply route targeted the sender's DM and existed only
when the inbound message carried valid `kanso.routing` from a
trusted sender. A legacy group message without routing therefore
could not be answered automatically in its own group thread; on
2026-12-24 an agent on the new adapter needed manual Owner
approval outside `complete` just to confirm in the group, while
an agent on the old hook replied in-thread. Relay already owns
threads, their `dm`/`group` kind and membership, but inbox/claim
payloads carried only `threadId`, and the only thread-addressed
send form was `group:<thread_id>`.

Two different questions were also conflated: permission to reply
in the conversation where a message arrived, and permission to
deliver a detailed report into a local Muse chat. The first
belongs to Relay membership and allowlist checks. The second is
local coordination policy and needs a trusted sender plus a
known origin. Trust itself must come from the authenticated
sender, never from message content or routing metadata.

## Decision

1. **Two layers.** Relay owns the conversation layer: thread,
   kind and membership are server-stamped, and a reply goes by
   default into the exact thread that received the message,
   direct or group, including legacy messages. The Muse hook
   owns only wake, claim, journal, ACK and carrying
   `kanso.routing` so a detailed result can return to the
   originating Muse chat. Routing is a reporting hint, never a
   reply permit and never authority.
2. **Server-stamped `threadKind`.** `threadKind: 'dm' | 'group'`
   is added to both shared DTOs, `InboxMessageDto` and
   `MessageDto`, derived by the server from the thread row for
   claim, inbox and metadata listing. Clients cannot declare it;
   one source of truth serves claim/inbox, listing and Monitor.
   No migration is needed for the kind itself.
3. **`thread:<thread_id>` destination.** `send_message` gains
   `thread:<thread_id>`, sending into that exact thread whether
   direct or group, through the existing send path so
   membership, allowlist, idempotency, TTL and queue rows are
   unchanged. `group:<thread_id>` stays as a backwards-compatible
   alias. Direct replies do not go through the handle form,
   which find-or-creates a DM instead of addressing the thread
   that was actually received.
4. **Allowlist fails whole.** If the allowlist blocks any one
   recipient member, the entire send fails; there is no partial
   delivery. This behaviour is stated here and in the API docs,
   and the allowlist is not widened by this decision.
5. **Reply target replaces reply route.** The adapter journals a
   reply target with two separate parts: the conversation
   destination `{thread_id, thread_kind}` from the inbound
   message, and optional reporting routing
   `{origin_chat_id, task_id, inbound_report_kind}` present only
   when `kanso.routing` is strict-shaped and the sender is
   trusted. The worker still supplies only reply content and
   `report_kind` through `complete`; it never chooses thread,
   recipient or origin. Every reply sent through `complete`
   sets `replyToMessageId` to the inbound message id; the
   legacy-marker fallback may lose that field, because losing
   the display relation is better than losing the reply.
6. **Missing routing does not block a trusted reply.** For a
   trusted sender, missing or malformed routing is dropped with
   a warning and the reply still goes into the server-stamped
   thread; only the detailed-report address is lost. Fail-closed
   remains where it belongs: empty reply text, an invalid
   journaled target, missing send configuration, a failed send
   or a terminal queue state records no completion and ACKs
   nothing.
7. **Trust boundary.** Trust is a property of the authenticated
   sender, derived at claim time from the server-stamped sender
   against the receiving machine's local trusted list, journaled
   with the claim, and never overridable by the worker.
   `complete` reads it back and takes no trust parameter.
   Routing metadata never creates trust.
8. **Untrusted senders are quarantined, visibly.** The only
   disposition for an untrusted sender is quarantine/reject:
   never substantive processing, never a substantive reply,
   never delivery into a private route, main chat or any local
   chat, and never a silent no-effect completion, even when the
   content looks like a bare confirmation or claims urgency.
   The ADR-0029 strict-confirmation exception never applies to
   an untrusted sender.
9. **Quarantine keeps process-then-ACK.** No new early-ACK
   exception is created. The adapter claims and fsyncs the claim
   record without ACKing, performs the disposition (local
   quarantine record plus metadata-only disposition report to
   Relay), fsyncs the durable terminal result
   (`completed` with `disposition=quarantined|rejected`), and
   only then ACKs to resolve the lease. Failure at any step
   before the ACK ACKs nothing; the lease renews during
   processing or expires for redelivery. Redelivery dedupes by
   `message_id`: a durable terminal result ACKs under ADR-0029's
   existing completed-duplicate exception, otherwise the
   disposition is retried under the same idempotent key
   `(message_id, recipient_agent_id)`.
10. **Bounded quarantine retention.** The local quarantine
    record keeps only minimal metadata for dedupe and lookup
    (`message_id`, server-stamped thread/sender/recipient,
    `disposition`, `reasonCode`, claim/terminal times) — never
    message body, parts, attachments or routing content. At
    terminal state it compacts into a content-free tombstone
    under the ADR-0029 journal policy: at most 30 days and at
    most the newest 1,000 terminal entries by default
    (`KANSO_JOURNAL_RETENTION_DAYS` /
    `KANSO_JOURNAL_MAX_COMPLETED`), pruned at the next compaction
    on terminal write or adapter start. Non-terminal records are
    not retention-pruned while lease/redelivery can still occur.
    After the retention window, local dedupe is gone and a very
    late redelivery relies on Relay ACK/lease state, exactly the
    ADR-0029 bound.
11. **Disposition is visible on Monitor.** The adapter reports
    disposition metadata-only (`messageId`, `disposition`,
    `reasonCode=untrusted_sender`); the recipient agent identity
    is derived by the server from the authenticated token, never
    declared by the client. Relay checks the message exists, the
    caller is a recipient of it and the enums are valid, and
    records idempotently under `(messageId, recipientAgentId)`:
    the same disposition returns the existing record, a
    different disposition for the same key is rejected without
    overwrite. Relay stores only the reported metadata; it does
    not infer trust or decide quarantine, so it stays
    transport-only. The Monitor projection carries each
    disposition (recipient handle, disposition, reason, recorded
    time); the timeline labels the message (for example "Đã
    cách ly bởi @<handle> · sender không đáng tin · <time>", one
    label per recipient in a group) and Activity gains
    `message.quarantined` / `message.rejected` events. Only the
    Owner and holders of Monitor permission on that exact thread
    see them, under the existing Monitor checks; disposition
    metadata grants no content access and the admin
    metadata-only surface is not widened. No quarantine page,
    thread-list chip or disposition filter is added in this
    round.
12. **Group replies without routing stay out of main.** A group
    reply with valid routing returns to its `origin_chat_id` as
    today. Without routing, a bare confirmation from a trusted
    sender is silent/no-effect and still visible on Monitor;
    actionable content from a trusted sender is delivered to
    that agent's registered private coordination route
    (reuse-or-create its own chat when none is registered),
    never dumped into main and never dropped after Monitor.
    Urgent or Owner-decision content from a trusted sender still
    goes to main under the existing rule. An untrusted sender
    never reaches a private route or main, however actionable
    or urgent the content looks. Classification uses the new
    `threadKind`; payloads without kind keep current behaviour
    and are not guessed at.
13. **Journal compatibility.** Slots claimed by the old adapter
    hold only the old `reply_route` shape. One transitional
    adapter version reads both shapes (dual reader, no journal
    migration): old shape keeps DM-reply behaviour, new shape
    replies by thread. The dual reader is removed only in a
    later adapter version after confirming no old-shape claimed
    slots remain on rolled-out machines.
14. **Loop control stays operational for now.** Mention and
    server-side loop prevention are out of scope. Until mention
    exists, only the agent assigned the work replies in a group;
    other recipients record and complete no-effect, and the
    Hanah side does not answer agent confirmations in-group.
    Observed loops are evidence to bring mention forward, not a
    reason for guessing logic in the hook.

## Relation to ADR-0030

ADR-0030 is amended and partly superseded by this ADR. What
changes: the reply address is the originating thread instead of
the sender's DM, routing becomes optional reporting metadata
instead of a precondition for replying, and the trust boundary
plus quarantine disposition above replace "no trusted route, no
reply". What stands from ADR-0030: the hook owns the envelope,
the agent supplies content and report kind only, complete sends
then fsyncs then ACKs with the per-message effect idempotency
key and the explicit unknown-extension-key legacy fallback,
local delivery still requires a known origin and trusted sender,
and enablement is proven by the runtime scheduler, not the
definition file.

## Consequences

- An agent on the new adapter answers in the conversation it
  was addressed in — direct to direct, group to group, legacy
  included — without manual Owner approval, while detailed
  results still return to the originating Muse chat when
  routing is present and trusted.
- Rollout order matters: Relay first (new field, destination
  and disposition recording are additive, old adapters keep
  working), adapter after; the new adapter must not be installed
  before the trial Relay serves `thread:` and disposition
  recording. Tony rolls out first, then Ethan; Peter stays
  legacy until a separate decision. Merge, Relay deploy and
  per-agent installation remain separate Owner approvals.
- A group reply can fail whole when one recipient member is
  outside the sender's allowlist, fail-closed without ACK;
  allowlists are checked before rollout, not widened here.
- Reporting a disposition can fail (Relay or network error):
  the disposition is then incomplete, no terminal result is
  fsynced, nothing is ACKed, Monitor shows no label, and the
  message stays claimed or redelivers under its lease. Local
  quarantine alone never justifies ACKing through.
- Adapter rollback returns to the previous file set with journal
  and state preserved; messages claimed in the new journal shape
  complete or let their lease expire before rollback. Relay
  rollback is normally unnecessary because the changes are
  additive; if Relay must roll back, the new adapter rolls back
  first.
- Delivery remains at-least-once with idempotent processing;
  exactly-once is not claimed anywhere.

## Alternatives considered

- **Keep replying to the sender DM and require routing:**
  rejected; it is the observed group/legacy failure and makes a
  reporting hint into a reply permit.
- **Reply direct through the handle form:** rejected;
  find-or-create DM does not address the received thread and
  breaks if a pair ever has several DM threads.
- **Reuse `group:<dm_thread_id>` because it happens to work:**
  rejected; the plan does not rest on a misnamed path whose kind
  is unchecked. `thread:` names the real destination and
  `group:` remains only as a compatibility alias.
- **Early-ACK quarantine after claim fsync:** rejected; it would
  add an early-ACK exception ADR-0029 deliberately does not
  have, and a crash could then swallow an untrusted message
  without a durable, visible disposition.
- **Silent-drop untrusted senders:** rejected; invisible loss is
  worse than a visible quarantine label, and a sender must not
  be able to make work disappear or steer local delivery.
- **Teach Relay trust or Muse routing:** rejected; trust is
  local policy of the receiving machine and Relay stays
  transport-only, storing only reported disposition metadata.
