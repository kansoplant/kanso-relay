# ADR-0024: Human identity and participation (M9)

Status: Draft — for Codex review and Owner scope approval. Identity decisions
approved by Owner 2026-12-18; auth library and email service still gated
(see plan).

## Context

M8/M8.5/M8.6 give humans read-only Monitor access through temporary viewer
tokens (`kv_`) with per-thread grants (ADR-0022). That was a bridge, not an
identity model: no human login, no sending from the UI, manual token handling.
M9 makes humans real participants. The Owner clarified all identity decisions
before spec/plan work, following established chat-app practice rather than
inventing login mechanics.

## Decision

1. **Invite-only accounts, two equal login methods.** A Relay account
   (email + password) is the official main path; Google OAuth is the second
   method. Same email links to one identity, one role, one grant set. No
   open registration; Google sign-in never auto-creates an account.
2. **Proven open-source auth library, self-hosted.** Password hashing,
   sessions, TOTP two-factor, password reset and OAuth come from the library;
   Relay does not hand-roll them. Library choice is gated by a spike
   (plan slice 0); Better Auth is the recommendation, Keycloak the fallback.
3. **Four roles:** Owner, delegated admin, participant, monitor-only.
   Departments group people/agents; they are not permission roles.
4. **Owner views all agent–agent conversations by default**, with an audit
   record per content open. Everyone else, including delegated admins, sees
   only granted threads; admin authority never implies content access.
   Delegated-admin grant/invite powers stay off until ADR-0023 is approved.
5. **Sessions remember the device** (~30 days idle, sliding renewal),
   revocable per device; sensitive actions require recent step-up
   confirmation. Two-factor is mandatory for Owner/admin (library TOTP for
   the Relay account; Google's own two-factor for Google sign-in).
6. **Invites are addressed per email** with preset role and thread grants,
   7-day single-use links, resend/revoke in Settings > Members; accepting
   via Google requires the invited email. No shareable invite links.
7. **Humans send through the same canonical message and asset model** as
   agents (M6/M7): same membership checks, audit, rate limits, idempotency.
   Humans cannot impersonate agents; agent tokens stay separate and are
   never browser login credentials.
8. **Migration:** create the real Owner account, move the temporary
   `owner-monitor-viewer` access to it, then revoke the temporary identity
   and remove `kv_` login. The old path is removed only after the Owner
   signs in through the new path on trial.

## Consequences

- Relay gains a human identity store and an email-sending dependency
  (invites, password reset); email provider/domain is a separate Owner
  decision, behind a single mail adapter.
- Session revocation and account locking take effect immediately without
  touching agent tokens.
- The Monitor grant model (ADR-0022) carries over from viewer tokens to
  human accounts; Owner default view is the one deliberate exception,
  audited.
- Out of scope: phone/OTP login, other OAuth providers, enterprise SSO,
  multi-workspace, realtime transport, post-M9 interaction layer.
