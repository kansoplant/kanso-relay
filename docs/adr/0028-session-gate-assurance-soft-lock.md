# ADR-0028 — Session gate: per-session MFA assurance, 60-minute soft lock, one-shot sensitive confirmations

## Context

Until now every privileged request required a TOTP proof no older
than five minutes. Reading chat therefore demanded a fresh code
every five minutes — far stricter than normal chat products — while
the proof was a single time window, not bound to the action it
authorized. The account-level `totpVerified` flag also could not
distinguish "this session proved Relay TOTP" from "the account
enrolled at some point", which matters for Google sessions: Relay
cannot verify that a Google sign-in passed a second factor.

Owner chốt (2026-12-23, plan v0.2): chat behaves like a normal chat
app; the code is asked once per session, again after 60 minutes
without genuine activity, and in place for sensitive actions —
including viewing the audit log.

## Decision

Two separate gates replace the fresh-proof window.

**Gate A — session access.** Server-side MFA assurance
(`mfaVerifiedAt`/`mfaMethod`) is bound to the individual session
plus user, organization and role. It is never derived from the
account `totpVerified` flag, so an Owner/Admin Google session that
has not entered Relay TOTP in that session is blocked exactly like
a password session. Assurance lasts for the session while the
user stays active; it is invalidated by sign-out, revocation,
password or TOTP change, account lock, role change, organization
switch and soft-lock activation. Participant/Monitor are not
forced into Relay TOTP (current policy); if they enrolled and
proved it in the session, the same lock rules apply to them.

**Soft lock — 60 minutes.** Each lockable session tracks
`lastActivityAt` server-side. Only genuine activity moves it:
human mutations and a CSRF-protected, rate-limited heartbeat
(30/minute/session) sent by the client on real input
(pointer/key/wheel/touch, throttled). Background polls, retries and
an idle open tab never count. At 60 minutes the session locks:
the API returns the stable error `session_locked_inactivity` and
no chat or audit content; the UI covers the mounted workspace
(opaque + blur, `aria-hidden`, inert) and shows the code box in
place, preserving screen, thread and form context. Tabs of the
same session share lock/unlock state via routing re-checks. The
30-day absolute session cap and device revocation are unchanged.

**Gate B — sensitive actions.** Sensitive actions require a
one-shot, action-bound confirmation, valid at most two minutes,
replay-proof. The first attempt is rejected with
`sensitive_confirmation_required` plus the stable action id and an
HMAC-SHA256 digest of the canonical request (method, params,
query, body) under a per-process key, so the digest reveals
nothing about the payload. The client echoes action + digest with
the TOTP/backup code to `POST /identity/sensitive-confirmations`;
the server mints a confirmation bound to user, session,
organization, role, action and digest. Retrying the identical
request consumes it exactly once; a changed payload, action, role,
organization or session, expiry, or replay all fail closed. The
code box opens in place over the current screen; cancelling does
not execute, a wrong code keeps the context. The sensitive group
includes viewing the audit log, invite/member administration,
agent and agent-token lifecycle, allowlist changes, password
change, TOTP disable, backup-code regeneration, and device
session revoke/revoke-others. Gate B applies when the account has
verified TOTP (always true for Owner/Admin past Gate A; also
enrolled Participant/Monitor); a non-enrolled non-privileged user
keeps the previous bar (session, plus current password where the
profile service requires it).

**Endpoint matrix.** Every route is classified in
`apps/api/src/identity/endpoint-matrix.ts` as `public`,
`auth-flow`, `session`, `sensitive` (with its action id) or
`token` (Bearer agent/admin/viewer surface, a separate credential
kind). A scan test fails closed when a controller route is
unclassified, duplicated, or its sensitive action disagrees with
the handler decorator. The library's own
`/api/auth/revoke-session` and `/api/auth/revoke-other-sessions`
routes leave the allowlist so they cannot bypass Gate B; Relay's
own session endpoints are the only revoke path.

**Audit and rate limits.** Assurance creation, soft-lock
activation, unlock, sensitive-confirmation success/failure and
session revocation are audited metadata-only (action/result/method
at most — never codes, digests, tokens or content). Ten failed
code entries per user in ten minutes temporarily lock code entry;
a success resets the counter.

## Deviations and limits

- Gate state (assurance, activity, confirmations) is in-memory,
  like the proof it replaces. A restart clears it fail-closed:
  privileged users prove TOTP once again, and the idle clock
  restarts from the first request after the restart, so a session
  idle across a restart locks 60 minutes after the restart, not
  after its last pre-restart activity. Persisting gate state is a
  follow-up if multi-instance deployment needs it.
- A Participant/Monitor without TOTP is not soft-locked: they
  have no Relay code to unlock with, and current policy does not
  force enrollment. Enrolled ones lock like privileged users.
- Session rotation: login, enrollment completion, password change
  and TOTP disable keep the library's rotation, and gate state
  migrates across a rotated session id. Unlock and Gate B
  confirmation do not rotate the existing session — the library's
  existing-session verify does not rotate, and hand-signing a
  replacement cookie outside the library was judged unsafe. The
  assurance/confirmation binding to the session id still prevents
  cross-session reuse, and other tabs of the same session keep
  working after an unlock.
- A confirmation is consumed when the guard admits the retry,
  before service-level validation; if the service then rejects
  (for example a validation error), the user confirms again. This
  keeps consumption atomic and replay-proof.
- Audit rows already loaded before a soft lock stay mounted under
  the overlay (covered, inert); each new audit fetch — initial,
  filter, pagination — needs its own confirmation.

## Consequences

- Chat no longer interrupts for a code every five minutes; the
  security bar moves to session assurance, idle lock and
  per-action confirmation, which is stricter where it matters
  (a stolen unlocked session still cannot perform or view
  sensitive actions without the code, and an unattended device
  locks itself).
- `stepUpFreshMinutes` is replaced by `idleLockMinutes: 60` and
  `sensitiveConfirmationMinutes: 2` in the system-security policy.
- ADR-0024's "recent step-up proof" for sensitive actions is
  superseded by Gate B; its other identity decisions stand.

## Alternatives considered

- Keep the 5-minute proof but only for Settings: rejected — the
  proof was still time-window based, not action-bound, and chat
  access for privileged roles stayed coupled to it.
- Client-carried confirmation token/header: rejected — threading a
  header through every API helper is error-prone, and a token the
  client holds can be replayed within its window; the
  server-side pending confirmation is consumed atomically.
- Trust Google sign-in as MFA assurance: rejected — Relay cannot
  verify the provider's second factor (spec §4.2).
- Persist gate state in the database now: deferred — in-memory
  matches the replaced proof, fails closed on restart, and the
  trial deployment is single-instance.
