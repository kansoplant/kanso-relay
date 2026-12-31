# One-message window: ingress exclusivity + legacy-reader fence procedure

Status: **pre-claim proof implemented (Step E gate closure,
2026-12-31): server mailbox fence (ADR-0044) + daemon fence verify
+ pre-claim gate.** This is the procedure for the exact-run packet;
nothing here authorizes a real message, a route change,
provisioning or an exact-run. Those stay separately approved, and
the window opens only in the approved exact-run window with fresh
evidence (fence epoch/TTL, zero-outstanding, route CAS). This
document is the P2 artifact: how the trial window proves the
Coordinator mailbox contains exactly the one approved message,
that no producer can add another, and that the legacy reader
cannot claim/ACK during the window — and how the mailbox is
handed back afterwards.

Companion mechanisms: the P1 gatekeeper
(`src/relay/gatekeeper.mjs`, ADR-0043), the server mailbox fence
(ADR-0044) and the daemon pre-claim gate
(`src/composition/preclaim-gate.mjs`: fence verify, G3
outstanding-check, G5 provenance, G6 evidence mode,
dispositionGate). The procedure is the first layer; the fence +
pre-claim gate + ingress check + post-claim pin are the enforcing
layers. Neither layer alone is sufficient; the exact-run packet
must evidence both. The operator holds the recipient token for
fence acquire/release — the node credential cannot acquire,
release or read the fence; the daemon only verifies the sealed
fence with the agent token before claim.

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
   `maxClaims: 1` — the only accepted value) with the fence pins
   `expectedFenceEpoch`, `expectedIdempotencyKey` and
   `expectedMessageId` (the consumed message identity, known only
   after the pinned send lands — a config authored before that is
   not yet a claimable window and fails closed); owner-risk gaps,
   if ever accepted, are named per gap in `ownerAcceptedGaps`
   (default empty; G3 can never be named). `check-config` passes and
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
3. No outstanding work in scope (plan P8/G3): the pre-claim gate's
   `POST /node/outstanding-check` proves zero outstanding
   (admitted/in_doubt/ack_pending/canonical_pending) for the
   recipient/registration with a matching journal continuity
   anchor, fresh inside the window — not from an empty new journal
   and never waivable.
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
metadata), not merely requested. The server mailbox fence (§4) is
the enforcing producer gate inside Relay: once acquired on a
provably empty mailbox, every enqueue except the one allowed
(sender, idempotency key) send is rejected `mailbox_fenced` until
explicit epoch release. The operational freeze above remains as
defence in depth so producers do not burn errors against the fence.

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
3. **Mailbox fence**: the operator (recipient token) acquires the
   fence on the provably empty mailbox, pinning the allowed sender
   + idempotency key; the one pinned send seals it with
   `consumedMessageId`. The daemon verifies pre-claim
   (`GET /queue/mailbox-fence`, agent token): state `sealed`, epoch
   / sender / idempotency key / consumed message exactly as pinned
   in gatekeeper config, not expired, all-sender counts
   `pending: 1, claimed: 0`. Any mismatch holds before claim,
   budget unspent. The node credential cannot acquire/release/read
   the fence.
4. **Daemon-side check**: the gatekeeper ingress check requires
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

The pre-claim proof is the sealed fence itself: acquire proved the
mailbox empty across **all** senders, the enqueue gate kept it that
way, and the daemon's fence verify (§4.3) re-proves sealed + pins +
`pending: 1, claimed: 0` immediately before claim. The
sender-scoped shadow summary and the post-claim pin remain defence
in depth, not the proof.

## 6. Window execution order

1. Producers gated + evidenced (§3); legacy reader quiesced (§4.1).
2. Drain verified (§5.2); operator acquires the mailbox fence
   (recipient token, allowed sender + idempotency key pinned);
   route transition `legacy` → `admission_required` with expected
   epoch/CAS + audit (§4.2).
3. Trial message sent with the pinned idempotency key (sole
   producer act in the window); the fence seals with its message
   ID. Gatekeeper config is pinned to the fence epoch + consumed
   message ID; daemon reports READY_FOR_PINNED_SEND evidence
   (fence epoch/TTL, route epoch, zero-outstanding) per packet.
4. Daemon launch (`run-once`, or `run` — the gatekeeper loop stops
   terminally once the budget is spent): recovery → readiness →
   pre-claim gate (fence verify + outstanding-check + provenance +
   evidence mode) → gatekeeper reserve → ingress check →
   `claim_in_flight` durable → one claim → pin check → handler →
   settlement → ACK.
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
3. Only then: route back to `legacy` (epoch CAS + audit) with the
   fence still held, then the operator releases the fence by exact
   epoch (recipient token), legacy reader restarted, producer gate
   lifted, deferred coordination messages released, queues clean
   and health ok confirmed.
4. Evidence pack: gatekeeper state record (run ID, state, entry/
   message/attempt IDs, launch count), ingress observations, route
   transition audit, claim/submit/receipt/ACK markers, the one reply
   message ID, hand-back timestamps. Metadata only; no content.

## 8. Open residuals (not closed by this procedure)

- **Fence release is operator-held**: expiry never auto-releases
  (fail closed); a forgotten fence blocks that one recipient until
  explicit epoch release with the recipient token. The daemon
  cannot release it.
- **Windows durability** of the gatekeeper record (native flush/ACL/
  lock) is plan P6. The store fsyncs the tmp file through a
  read/write (`r+`) handle before rename and fails closed if that
  fsync fails, but Windows gets no directory fsync here and no
  Windows durability guarantee is claimed.
- G1–G7 disposition closure is implemented daemon-side (defer /
  confirm / outstanding-check / ack lookup / provenance / evidence
  mode / receipt anchor) against the PR1 server contract; it gates
  the exact-run until the server side is merged, deployed to trial
  and evidenced fresh inside the window. G3 remains nonwaivable.
