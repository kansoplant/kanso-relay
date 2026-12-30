# ADR-0043 — Local Node Daemon one-claim gatekeeper budget

Status: proposed for Codex review (one-message plan v3 §1, P1+P2;
no exact-run, real message, route change, provisioning or deploy in
this slice).

## Context

The one-message trial needs "at most one cumulative claim/submit
across restarts" as an enforced gate, not an operator promise.
Before this slice the daemon config had no cumulative budget,
`claimOne()` sent only `limit: 1` + registration, `run-once` bounded
one invocation while `run` looped, and a restart could claim again.
Ingress exclusivity and legacy-reader fencing existed only as plan
text. Shadow Gate 2 (118/118) proved metadata observation only and
closes none of this.

## Decision

- Optional versioned `gatekeeper` config object (unknown fields
  rejected): run ID (UUID), `maxClaims` fixed at exactly 1 (any
  other value is invalid, not a wider budget), expected sender,
  optional expected message, expected route epoch, session
  generation, deadline, state path, ingress snapshot age. Declaring
  it requires `single_route` plus a pinned registration; undeclared
  keeps existing behaviour, and the exact-run procedure mandates
  declaring it.
- Durable reserve before any claim (`src/relay/gatekeeper.mjs`):
  an O_EXCL-created, fsynced, digest-sealed record bound to
  run/recipient/registration/generation/epoch/sender/message/
  deadline. States `not_claimed` → `claim_in_flight` (persisted
  before the claim request is sent) → `claimed` /
  `claim_outcome_unknown` / `claim_rejected_definite`. Only proven
  `not_claimed` may relaunch under the same approval; a restart
  that finds `claim_in_flight` treats it as outcome-unknown.
  Budget is consumed by every sent claim request, including idle
  and pin-mismatch claims. Corrupt/mismatched state fails closed.
- Pre-claim ingress check: with a gatekeeper declared, the client
  allowlist additionally permits the passive shadow summary for
  exactly the pinned sender in `single_route`; the claim proceeds
  only on a fresh `pending: 1, claimed: 0, deadLetter: 0` snapshot.
  Holds are pre-claim and leave the budget `not_claimed`.
- Post-claim pin: sender/message/route-epoch/session-generation are
  checked against the packet before the handler runs; the claim is
  recorded first, so a foreign entry is held un-ACKed with the
  budget spent and is never submitted.
- The `run` loop stops terminally once the budget is spent instead
  of iterating into the fence; pre-claim holds/defer may resume
  until the deadline.
- P2 procedure doc
  (`apps/local-node-daemon/docs/one-message-ingress-procedure.md`):
  producer gate, legacy-reader quiesce plus the existing server
  fence (`admission_required` refuses non-registration claims),
  drain verification, window order and hand-back only after
  uncertainty resolves.

## Consequences

- One claim per run ID is enforced by durable state across process
  and machine restarts, with evidence (`launchCount`, entry/message/
  attempt IDs, hold codes) in the gatekeeper record.
- A lost claim response, a crash mid-request, a definite denial, an
  idle claim and a foreign claim all spend the budget: the trial
  stops and reconciles instead of retrying. That is the intended
  fail-closed cost of a one-message window.
- **P2 is BLOCKED for exact-run: there is no pre-claim proof of
  mailbox exclusivity.** No server-side producer gate exists and
  foreign-sender queue totals are not observable through the
  sender-scoped summary, so the ingress check cannot prove the
  mailbox holds only the approved message before the claim; the
  post-claim pin is containment, not proof. This slice widens no
  permission (no `GET /queue`, broader sender scope or totals
  endpoint) to close the gap — an own-recipient totals read or a
  server producer gate needs its own approval. Windows durability
  (P6) is likewise not claimed: the tmp file is fsynced via a
  read/write (`r+`) handle before rename and an fsync failure
  aborts the transition, but Windows gets no directory fsync here.
  G1–G7 (P3) unaffected.

## Alternatives considered

- Config-only `maxClaims` counter in process memory: lost on
  restart, exactly the failure plan v3 R1 rejected.
- Server-side claim pinning (message/sender in the claim request):
  stronger, but changes the queue contract for all recipients;
  deferred — the daemon-side pin plus ingress check bounds the
  trial without widening the API in this slice.
- Making the gatekeeper mandatory for every `single_route` config:
  breaks the existing activation contract and tests for a bound
  only the one-message window needs; the procedure mandates it for
  the window and a declared-but-unbuilt gatekeeper holds
  `gatekeeper_missing` instead of running ungated.
