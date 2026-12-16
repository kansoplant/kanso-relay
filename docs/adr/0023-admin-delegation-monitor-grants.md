# ADR-0023 — Scoped Admin delegation for Monitor grants (DRAFT)

**Status:** draft, awaiting Owner approval. Until approved, ADR-0022 stands
unchanged: only the Owner issues viewer tokens and Monitor grants, and the
M8.5 Settings UI is Owner-only for grant/token/role management.

## Context

M8.5 adds a Settings UI for Monitor grants. The Owner approved (2026-12-17)
that an Admin may manage Monitor grants/audit metadata within a scope, with
the Owner keeping the highest authority. ADR-0022 currently reserves grant
issuance to the Owner (`OwnerGuard`), so Admin delegation needs this
amendment before any code enables it (M8.5 slice 6b, separate from the
Owner-only grant UI in slice 6a).

## Decision (proposed)

- An Admin may issue/revoke Monitor grants only inside an explicit scope set
  by the Owner (named threads and/or departments). No scope = no delegation.
- Department scope is dynamic and fail-closed, never a snapshot taken at
  issuance. A thread qualifies under a department scope only while the
  department is activated and every thread participant is a current member
  of that department; the grant recipient must likewise stay inside the
  scope the Owner set. At issuance the backend records the qualifying
  department and participant set so later changes can be re-evaluated.
- Thread membership changes (`thread.member_added` /
  `thread.member_removed`), department membership or activation changes,
  and changes to the Admin's own scope trigger immediate re-evaluation of
  every delegated grant they affect. If a thread or recipient no longer
  qualifies — a participant from outside the department was added, a
  participant or the recipient left the department, or the department was
  deactivated — the delegated grant is revoked at once (not merely hidden),
  audited with reason `scope_no_longer_qualifies`, and the Admin cannot
  issue a replacement until the thread qualifies again. Removing a
  participant does not revive a revoked grant; re-adding one requires a
  new grant. Owner-issued grants are unaffected by delegation-scope
  re-evaluation.
- An Admin can never grant content access to themselves, widen their own
  scope, issue/revoke viewer tokens, or manage roles/agent tokens; those
  remain Owner-only.
- Every delegated grant records actor, delegator (the Owner who set the
  scope), reason, and expiry in the audit log. Grants always expire;
  indefinite delegated grants are not allowed.
- When an Admin loses the Admin role or their scope shrinks, grants they
  issued outside the remaining scope are revoked in cascade and audited.
- Admin audit access is metadata only; admin authority is never content
  authority. Reading Monitor content still requires a grant like any viewer.

## Consequences

- Backend needs a delegation-scope record and grant checks against it;
  UI alone never enforces scope. Membership/activation change paths must
  re-evaluate delegated grants in the same transaction (or fail closed
  until re-evaluation completes), so a disqualifying change can never
  leave a live delegated grant behind.
- Slice 6a (Owner grant UI) does not depend on this ADR; slice 6b does.
- If the Owner does not approve, M8.5 ships Owner-only Settings and this
  draft is withdrawn, with no code change needed.

## Alternatives considered

- Owner-only forever: simplest, but keeps the manual bottleneck M8.5 exists
  to remove.
- Full Admin parity with Owner: rejected; token/role authority must stay
  with the Owner.
