# One-message window: ingress exclusivity + legacy-reader fence procedure

Status: **BLOCKED for exact-run — no pre-claim proof of mailbox
exclusivity exists yet (§5, §8).** This is the procedure for the
exact-run packet; nothing here authorizes a real message, a route
change, provisioning or an exact-run. Those stay separately approved
(one-message plan v3 §5). This document is the P2 artifact: how the
trial window would prove the Coordinator mailbox contains exactly the
one approved message, that no producer can add another, and that the
legacy reader cannot claim/ACK during the window — and how the mailbox
is handed back afterwards. Until the §8 blocker closes, that proof
cannot be made before the claim, so the window must not open.

Companion mechanism: the P1 gatekeeper (`src/relay/gatekeeper.mjs`,
ADR-0043). The procedure is the first layer, the gatekeeper's
pre-claim ingress check and post-claim pin are the enforcing layers
inside the daemon. Neither layer alone is sufficient; the exact-run
packet must evidence both.

## 1. Roles and window definition

- **Operator**: runs the daemon and the route transition; named in the
  exact-run packet with the kill switch.
- **Producer gate owner** (Hanah): owns the producer freeze list (§3)
  and is the only sender of the trial message.
- **Recipient**: the Codex Coordinator mailbox only. No other recipient
  is in scope; the gatekeeper config pins recipient + registration.
- **Window**: from the moment producers are gated and the legacy reader
  is quiesced (§3–§4), through route transition, the single claim, and
  settlement, until uncertainty is resolved and the legacy reader is
  handed back (§7). The gatekeeper `deadlineAt` bounds the claim side
  of the window; after it the daemon refuses to claim.

## 2. Preconditions (all evidenced before the window opens)

1. Exact-run packet approved: run ID, expected sender (Hanah),
   recipient, registration/generation, expected route epoch, expected
   message identity (or the rule that mints it), build + config digest,
   deadline, operator/kill switch, reconcile owner.
2. Gatekeeper declared in the daemon config (`gatekeeper` object,
   `maxClaims: 1` — the only accepted value); `check-config` passes and
   logs the `gatekeeperRunId`. The config must declare
   `budgetRoot`: an absolute path to the fixed, protected state
   directory that owns the budget record — the same directory that
   holds the continuity anchor, on the same durable volume as the
   journal/state. The budget record is canonical:
   `gatekeeper-<runId>.json` inside `budgetRoot`, named from the
   run ID alone and never derived from the `--config` location, so
   copying the config to another directory cannot mint a fresh
   budget for the same run ID. A `budgetRoot` anywhere else fails
   closed (`gatekeeper_budget_root_invalid`) before journal open;
   `statePath` may be omitted or set to exactly the canonical
   record path, any other value failing closed
   (`gatekeeper_state_path_invalid`) — editing `statePath` can
   never reset or relocate a spent budget, and a new run ID always
   gets its own record file. No gatekeeper config = no
   window: the daemon would run ungated and the procedure does not
   cover it.
3. No outstanding work in scope (plan P8): no `ackPending`, `in_doubt`
   or `canonical_pending` attempt for the recipient, evidenced from
   journal/state + permitted metadata, not from an empty new journal.
4. Native/Pool/durability readiness gates (plan P4–P7) already passed;
   readiness defer is pre-claim and must be resolved before the trial
   message is sent, so the window is not spent waiting.

## 3. Producer gate (ingress exclusivity, first layer)

Every path that can enqueue into the Coordinator mailbox is listed in
the exact-run packet and gated for the whole window, including:

- Hanah's own coordination/wake messages to the Coordinator (deferred
  until hand-back, or sent on the alternate channel named in the
  packet — never into the mailbox);
- Peter/Ethan/Tony task or status messages addressed to the
  Coordinator;
- automated producers: polling loops, stability watchers, cron/hook
  senders, decision-card or notification emitters that target the
  Coordinator;
- the Coordinator's own reply path is the single allowed egress; the
  one required reply is distinguished in the packet by its own message
  ID and is not a producer violation.

Gating means the producer is stopped or its sends are held before the
window opens, with the hold evidenced (process/loop state or queue
metadata), not merely requested. A producer that cannot be gated or
evidenced keeps the window closed. There is currently **no server-side
producer gate** in Relay: this layer is operational. That residual is
recorded in §8 and must be accepted or closed before exact-run.

## 4. Legacy reader quiesce + fence

1. **Quiesce**: stop the legacy reader path for the Coordinator
   (watcher/hook claim loop) and evidence it: no legacy process
   holding the mailbox, last legacy claim/ACK timestamps before the
   window, queue metadata showing `claimed: 0` for the expected
   sender scope.
2. **Server fence**: the route transition to `admission_required`
   (expected-epoch CAS + audit, plan §4) makes the server refuse any
   claim that does not name the active registration
   (`assertClaimRoute` in `apps/api/src/delivery/delivery-attempts.ts`):
   a legacy reader that restarts mid-window gets `admission_conflict`,
   it cannot claim or ACK the trial entry. Legacy inbox pull also
   withholds pending content for an `admission_required` recipient.
3. **Daemon-side check**: the gatekeeper ingress check requires
   `claimed: 0` in the expected-sender scope immediately before the
   claim; a legacy claim that raced the quiesce holds the window
   pre-claim (`gatekeeper_ingress_not_exclusive`), budget unspent.

## 5. Drain verification (before the trial message)

1. With producers gated and the legacy reader quiesced, observe the
   mailbox through permitted metadata only (shadow summary for the
   expected sender; no `GET /queue`, which requeues expired leases).
2. Drained means, over at least two observations spanning the producer
   gate taking effect: `pending: 0, claimed: 0, deadLetter: 0` in the
   expected-sender scope, plus the P8 no-outstanding evidence. A single
   empty snapshot is not sufficient (plan §1.3).
3. Only then is the one trial message sent by Hanah. After it lands,
   the expected state is exactly `pending: 1, claimed: 0,
   deadLetter: 0`; the daemon's ingress check re-proves this
   immediately before claiming, on a fresh snapshot
   (`ingressMaxSnapshotAgeMs`).

**BLOCKED — missing pre-claim proof:** the shadow summary is
sender-scoped (AC-04), so pending entries from a *foreign* sender are
not counted here, and there is no server-side producer gate (§3).
Nothing available to the daemon before the claim can therefore prove
the mailbox holds exactly the one approved message and nothing else;
the sender-scoped check plus producer discipline only bound the risk,
and the post-claim pin is containment after the budget is spent, not
proof before it. This slice deliberately does **not** widen any
permission to close the gap — no `GET /queue`, no broader sender
scope, no new totals endpoint in the client allowlist. Closing it
needs a separately approved own-recipient totals read or server
producer gate; until then P2 is BLOCKED and exact-run must not
proceed on this procedure. The
producer gate (§3) is what excludes them; if one nevertheless queues
ahead of the trial message, FIFO claim returns it and the gatekeeper
pin (sender/message/epoch/generation) stops the run before the
handler/submit, budget consumed, entry held un-ACKed for reconcile.
That outcome fails the window but cannot inject the foreign message.
Closing the visibility gap needs an own-recipient totals read or a
server producer gate — see §8.

## 6. Window execution order

1. Producers gated + evidenced (§3); legacy reader quiesced (§4.1).
2. Drain verified (§5.2); route transition `legacy` →
   `admission_required` with expected epoch/CAS + audit (§4.2).
3. Trial message sent (sole producer act in the window).
4. Daemon launch (`run-once`, or `run` — the gatekeeper loop stops
   terminally once the budget is spent): recovery → readiness →
   gatekeeper reserve → ingress check → `claim_in_flight` durable →
   one claim → pin check → handler → settlement → ACK.
5. Any hold stops the window at that layer with its reason code;
   nobody retries the claim under the same run ID. Pre-claim holds
   (ingress/defer/unhealthy) may relaunch under the same approval
   while `not_claimed` is proven and the deadline stands; every
   post-claim or outcome-unknown state reconciles first and a new
   attempt needs a new approval.

## 7. Hand-back

1. Stop new claims (daemon stopped or disabled) once the outcome is
   recorded in the gatekeeper state file.
2. Resolve all uncertainty first: receipt/canonical/ACK settled, or
   `in_doubt`/`ack_unknown` explicitly held with a named reconcile
   owner. While uncertainty stands, the route stays
   `admission_required` and the legacy reader stays fenced — never
   roll back by blind requeue.
3. Only then: route back to `legacy` (epoch CAS + audit), legacy
   reader restarted, producer gate lifted, deferred coordination
   messages released.
4. Evidence pack: gatekeeper state record (run ID, state, entry/
   message/attempt IDs, launch count), ingress observations, route
   transition audit, claim/submit/receipt/ACK markers, the one reply
   message ID, hand-back timestamps. Metadata only; no content.

## 8. Open residuals (not closed by this procedure)

- **No server-side producer gate**: §3 is operational discipline plus
  evidence. A producer outside the packet's list can still enqueue;
  the pin prevents injection but the window (and budget) is spent.
- **BLOCKED: no pre-claim proof of exclusivity.** Foreign-sender
  queue totals are not observable through the sender-scoped shadow
  summary (§5) and there is no server-side producer gate, so
  exclusivity across all senders cannot be proven before the claim.
  An own-recipient totals read or a server producer gate — each a
  separate approval, neither built nor permissioned here — would
  close this. Until one lands and is evidenced, exact-run is
  BLOCKED on P2; do not substitute the post-claim pin for proof.
- **Windows durability** of the gatekeeper record (native flush/ACL/
  lock) is plan P6. The store fsyncs the tmp file through a
  read/write (`r+`) handle before rename and fails closed if that
  fsync fails, but Windows gets no directory fsync here and no
  Windows durability guarantee is claimed.
- G1–G7 disposition (plan P3) is unaffected by P1/P2 and still gates
  the exact-run.
