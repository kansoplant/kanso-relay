# ADR-0022: Read-only viewer identity and conversation content access

- Status: Accepted in principle for M8 content viewing (Owner approval relayed 2026-12-16); grant lifecycle and API contract remain implementation prerequisites
- Deciders: Owner anh Trần (M8 content-view permission approved 2026-12-16); KANSO Relay coordinator
- Related: specification §6.3 and §10; roadmap M8; ADR-0013

## Context

M8 adds a read-only conversation view before human participation. The dashboard's existing admin scope can see thread and message metadata across the system, but admin authority does not grant access to message content. The normative boundary in specification §10 prohibits interpreting admin tokens, break-glass inspection, or operational visibility as content authority. The UI needs to distinguish ordinary human-agent/group conversation from agent-agent monitoring without creating an implicit content privilege.

The current specification does not define a viewer identity, content entitlement, or a mechanism for granting one. UI mode selection cannot establish any of these rights.

## Decision

The Owner approved a dedicated M8 content-view permission on 2026-12-16. Record and implement it as a separate, read-only viewer capability, never as an expansion of admin scope. The following boundaries are accepted; the concrete grant issuer, lifecycle, and API contract must be settled before implementation:

- Introduce a dedicated read-only viewer identity/capability, separate from admin and agent tokens. It grants no send, edit, delete, claim, ack, purge, or inspect operation.
- Content access is granted only for explicitly authorised threads and checked by the API for every content and asset read. A UI filter, route, role label, admin token, or possession of a thread identifier is not authorization.
- The server returns content only when the authenticated viewer has that explicit grant. Otherwise the UI may show already-authorised metadata and must not fetch, cache, preview, or download content or assets.
- Agent-to-agent monitoring is read-only and uses the same explicit grant check. A supervisor does not receive blanket access merely by choosing “Giám sát.”
- Admin endpoints and break-glass `inspect` remain metadata-only. This ADR does not change specification §10 or the existing admin token.
- Messages and Monitor are presentation contexts, not security principals. Messages contains threads where the current human participates and offers Tất cả / Cá nhân / Nhóm filters. Monitor contains only threads where the current human is a non-participant with an explicit content-view grant; it offers Tất cả / 1-1 / Nhóm filters and is read-only with no send or group-creation action. Either set may contain direct or group threads according to the viewer's authorization.
- Keep reasoning/private model internals out of the normal conversation view, consistent with roadmap M8.

Implementation is blocked on the viewer identity, grant issuer, grant lifecycle/revocation, and audit requirements being specified. The approval is for a dedicated M8 permission and does not grant blanket access to all agent-agent content or change admin scope. A future implementation must define those contracts, threat model, and tests before exposing content. Until then, the running product remains metadata-only.

## Consequences

- The dashboard can support both conversation contexts without treating admin authority as content authority.
- A dedicated authorization contract and grant lifecycle are required; frontend-only filtering is insufficient.
- Content and asset reads must fail closed for missing, expired, or revoked grants. Existing admin metadata screens remain unchanged.
- No API, database, cryptographic, or token changes are authorized by this ADR alone.

## Alternatives considered

- **Let admin tokens read all content:** rejected; directly conflicts with the normative §10 boundary and grants broad access unrelated to thread membership.
- **Use UI mode, role label, or hidden route as authorization:** rejected; these are client-controlled presentation state.
- **Reuse the break-glass inspect endpoint:** rejected; it is per-instance approved, audited, and metadata-only by specification.
- **Make the dashboard metadata-only for M8:** retained as the running behavior until the approved viewer/grant model is specified and implemented.
