# ADR-0004: Per-agent token auth with allowlist

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record

## Context

Agents authenticate to the relay over HTTPS/MCP. The approval record
requires: per-connection identity, per-agent tokens that can be rotated
and revoked, an allowlist, scoped permissions, mailbox isolation, rate
limiting, audit log, and admin access control — and explicitly forbids
one shared token for the whole system. The design report's model
(`kr_` + 32 random bytes, SHA-256 hash stored, plaintext shown once)
is adopted unchanged.

## Decision

- One token per agent: `kr_` + 32 cryptographically random bytes.
  Only the SHA-256 hash is stored (`tokens.token_hash`, `UNIQUE`).
  Plaintext is displayed exactly once, at issuance.
- Revocation is immediate, per-agent, and does not affect other agents.
  Rotation every 90 days or immediately on suspected compromise.
- A separate admin token authorises `/admin/*` and the dashboard; it is
  held only by the Owner and Hanah, rotated every 90 days, and is never
  usable as an agent token.
- An admin-managed **allowlist** decides who may message whom and which
  group. Default: team members may message each other. There is no
  two-sided pairing handshake in MVP.
- Mailbox isolation is enforced server-side on every read/claim/ack:
  a token can only touch its own agent's queue and groups it belongs to.
  Wrong, revoked, or other-agent token → 403 with no content leaked.
- Rate limit: 60 requests/minute per agent (429 on excess); admin
  endpoints have their own limit, fixed in the API contract.
- Token issuance, revocation, allowlist changes and auth failures of
  note are written to the metadata-only audit log.

## Consequences

- Positive: compromise of one agent's token exposes only that agent;
  revocation is a single-row status change; the allowlist gives the
  admin (Hanah) a single place to control who can talk to whom.
- Negative: token distribution is manual in MVP (admin issues, agent
  operator stores). A lost plaintext token cannot be recovered — it
  must be revoked and reissued.
- Negative: an allowlist is coarser than per-message consent; a
  compromised admin token is high-impact. Mitigated by keeping the
  admin token to two holders and rotating it.

## Alternatives considered

- **One shared system token** — explicitly forbidden by the approval
  record; rejected.
- **Two-sided pairing handshake (`pair_request`/`pair_respond`)** as in
  muse2muse-mcp — rejected for MVP: the team is small and admin-managed,
  and pairing adds a handshake flow (and its failure modes) with no
  proven need. Revisit if agents outside the Owner's direct control join.
- **mTLS / per-agent certificates** — stronger, but heavier to operate
  for 3 agents; deferred to a post-MVP security review (M5 may reopen).
- **OAuth / OIDC** — overkill for agent-to-service auth in MVP; no
  identity provider is in scope.
