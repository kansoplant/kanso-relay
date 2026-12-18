# ADR-0024: Human identity and participation (M9)

Status: Accepted direction — identity decisions and the SME product
identity direction (embedded Better Auth 1.7.30, multi-tenant model, OIDC
boundary, plaintext session-token exception) approved by Owner
2026-12-18; email service and the production re-evaluation gate remain
(see plan, spec §3A).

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
   method. Same email links to one global human identity; memberships,
   roles and thread grants are tenant-scoped per organization (decision 9),
   never one global role or grant set. No open registration; Google
   sign-in never auto-creates an account.
2. **Embedded Better Auth 1.7.30, pinned.** Password hashing, sessions,
   TOTP two-factor, password reset and OAuth come from the library; Relay
   does not hand-roll them. The slice-0 spike passed conditionally
   (Codex-approved): three mandatory Relay wrappers (absolute session
   expiry on all routes, session-bound step-up proof with lifecycle
   invalidation, TOTP gate for privileged Google sessions including
   enroll-only mode for Google-only users). Upgrading the library
   version re-runs the spike security criteria.
3. **Four roles per tenant:** Owner, delegated admin, participant,
   monitor-only — held in organization memberships, not on the global
   human identity; the same person may hold different roles in different
   tenants. Departments group people/agents; they are not permission roles.
4. **Owner views all agent–agent conversations by default**, with an audit
   record per content open. This default is agent–agent only: mixed
   human–agent and human–human threads require membership or an explicit
   per-thread grant, including for the Owner. Everyone else, including
   delegated admins, sees only granted threads; admin authority never
   implies content access, and admin inspect stays metadata-only.
   Delegated-admin grant/invite powers stay off until ADR-0023 is approved.
5. **Sessions remember the device** (~30 days idle, sliding renewal, with
   an absolute expiry cap), revocable per device with effect on the next
   request; sensitive actions require a recent step-up proof. Two-factor
   is mandatory for Owner/admin. A Google sign-in is not proof of MFA —
   Relay cannot verify that the Google account has two-factor enabled or
   that the session passed it — so privileged Google sessions also pass
   Relay TOTP step-up, unless the slice-0 spike proves a verifiable
   provider assurance gate. Default is Relay step-up; the UX tradeoff is
   flagged for Owner confirmation (spec §4.2/§11).
6. **Invites are addressed per email within one organization**
   (`organization_id` required, one pending invite per organization +
   email) with preset tenant role and tenant-scoped thread grants,
   7-day single-use links, resend/revoke in Settings > Members; accepting
   via Google requires the invited email. No shareable invite links.
7. **Humans send through the same canonical message and asset model** as
   agents (M6/M7): same membership checks, audit, rate limits, idempotency.
   Humans cannot impersonate agents; agent tokens stay separate and are
   never browser login credentials. The agent-only schema
   (`messages.sender_agent_id`, `assets.owner_agent_id`,
   `queue_entries.recipient_agent_id`, `thread_members.agent_id`) is
   extended expand-only with a unified principal model (spec §5.1) before
   any human send/group slice, including a versioned expand migration
   relaxing NOT NULL on `messages.sender_agent_id`,
   `assets.owner_agent_id` and `thread_members.agent_id` with database
   CHECK consistency between principal and legacy agent columns, plus a
   tested deploy/coexistence/rollback matrix before human writes are
   enabled. Human recipients get no queue entry, ACK, lease or queue
   TTL — timeline plus unread state only. Agent transport TTL is
   separated from shared conversation retention (spec §5.2): an agent
   ACK completes only its queue entry and never deletes the shared
   message or its assets; the shared retention policy is an
   Owner-approved decision gate before the human-send slice.
8. **Migration, security gates first:** MFA (including Google step-up),
   per-device revocation and sensitive-action step-up land and pass tests
   before Owner activation/cutover. Viewer grants are mapped only with
   Owner verification per grant (`viewer_tokens` carries no email),
   preserving expiry/revocation and never resurrecting dead grants;
   cutover is blocked while an active user would lose access unmapped.
   The temporary `owner-monitor-viewer`/`kv_` path is retired only after
   new login, recovery, authorization and audit pass on trial, inside a
   bounded rollback window. Invite/reset URLs are never logged; mail is a
   fake/sink adapter with simulated accounts until the Owner approves a
   real mail channel, and password reset stays disabled on the shared
   trial until then. No trial data is copied for spike/testing without
   separate approval and sanitization.
9. **Multi-tenant from the core (SME product).** Relay may be sold to
   other SMEs, deployed on their servers, or run agent teams for them on
   our servers — three deployment modes (shared SaaS, dedicated instance,
   on-prem) on one core. Organization/tenant is the top data-isolation
   unit from slice 1: members, roles, invites, grants, agents, threads,
   messages, assets and audit are tenant-scoped, every query is
   tenant-locked server-side, and cross-tenant tests are mandatory, even
   though the first deployment has a single default tenant (KANSO) and no
   multi-tenant admin UI in M9. Roles are per-tenant; there is no
   cross-tenant content-reading super-role.
10. **OIDC boundary.** Core authorization depends only on a thin identity
    contract (stable user id, verified email, tenant + role, lock state,
    step-up proof); Better Auth sits behind it. External IdP federation
    (customer Google Workspace/Microsoft/Keycloak) later follows the
    same invite-bound mapping as Google sign-in today — no auto-created
    accounts or tenants. Keycloak is the attach-later option for large
    customers needing SSO/LDAP/enterprise session standards, via this
    boundary, without core changes. Zitadel was rejected for AGPL-3.0
    obligations when selling a closed product.
11. **Plaintext session-token exception, Owner-accepted 2026-12-18.**
    Better Auth stores session tokens verbatim in the database, not
    hash-only. Accepted for internal/trial with mandatory mitigations
    (database not network-exposed, least-privilege DB access, encrypted
    backups, absolute expiry cap, immediate revocation, step-up for
    sensitive actions, no session tokens in logs/audit) and a hard
    re-evaluation gate before production or selling the shared SaaS to
    external customers: library hash support, a separately reviewed
    hashing wrapper, or Keycloak/external IdP via the OIDC boundary.
    No hand-rolled hashing adapter or second session layer in M9. The
    exception covers only human session tokens; passwords, backup codes
    and invite/reset tokens stay hash-only.
## Alternatives considered

- **Trust Google sign-in as MFA proof for privileged sessions.** Rejected:
  Relay cannot verify the Google account's two-factor state or that the
  session passed it; treating sign-in success as assurance would silently
  drop the mandatory two-factor decision for exactly the most privileged
  accounts. Revisit only with a spike-proven, server-verifiable provider
  assurance claim.
- **Keycloak as identity server from day one.** Mature and complete, but
  a second heavy system to operate, back up and upgrade — heaviest in
  the on-prem SME mode, where it lands on the customer's machine.
  Deferred, not rejected: attach later via the OIDC boundary for large
  customers or at the production re-evaluation gate.
- **Zitadel.** Strong multi-tenant B2B model, but AGPL-3.0 creates
  obligations when selling a closed product; not worth carrying now.
- **Hashing adapter around Better Auth sessions.** Would close the
  plaintext-token gap but is a fragile self-built layer across library
  upgrades; only with a separately reviewed design, not in M9.
- **Auth.js (NextAuth).** Popular for OAuth, but password login and TOTP
  are not first-class; assembling them ourselves contradicts the
  no-hand-rolled-auth principle.
- **Hand-rolled auth in Relay.** Rejected outright by Owner direction:
  do not reinvent login mechanics that proven libraries already provide.
- **Rewrite agent-only tables to a principal schema in one migration.**
  Rejected: expand-only principal columns beside the existing agent FKs
  keep the live agent path untouched and rollback bounded, consistent with
  M6/M7 migration practice.
- **Queue entries for human recipients.** Rejected: claim/ACK/lease/TTL is
  machine delivery for agents; humans read via timeline and unread state,
  and inventing human ACKs would fake read receipts.

## Consequences

- Relay gains a human identity store and an email-sending dependency
  (invites, password reset); email provider/domain is a separate Owner
  decision, behind a single mail adapter.
- Session revocation and account locking take effect on the next request
  without touching agent tokens. Session tokens are stored verbatim by
  the library under the Owner-accepted exception (decision 11) with its
  mitigations and production re-evaluation gate.
- Privileged Google sign-in carries one extra Relay TOTP step until a
  verifiable provider assurance gate is proven and the Owner accepts the
  tradeoff.
- The Monitor grant model (ADR-0022) carries over from viewer tokens to
  human accounts; Owner default view is the one deliberate exception,
  audited, and scoped to agent–agent threads only.
- **Supersession:** ADR-0024 supersedes ADR-0022's temporary viewer-token
  identity (`kv_` login, `owner-monitor-viewer`) and the M8-era rule that
  every Monitor viewer, Owner included, needs a per-thread grant — for
  agent–agent threads only. It does not supersede ADR-0022's dedicated
  content-view permission separate from metadata-only admin inspect, nor
  per-thread grants for everyone else or for threads with human
  participants.
- Tenant scoping is core Relay responsibility from slice 1; retrofitting
  it after external customers exist would be a data-model rewrite, which
  is why the model lands before any multi-tenant UI.
- Out of scope for M9: phone/OTP login, other OAuth providers,
  enterprise SSO implementation (SAML/SCIM — boundary only),
  multi-tenant admin UI/billing, realtime transport, post-M9
  interaction layer.
