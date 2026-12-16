# ADR-0022: Read-only viewer identity and conversation content access

- Status: Accepted and implementing for M8 (Owner approval relayed 2026-12-16)
- Deciders: Owner anh Trần (M8 content-view permission approved 2026-12-16); KANSO Relay coordinator
- Related: specification §6.3 and §10; roadmap M8; ADR-0013

## Context

M8 adds a read-only conversation view before human participation. The dashboard's existing admin scope can see thread and message metadata across the system, but admin authority does not grant access to message content. The normative boundary in specification §10 prohibits interpreting admin tokens, break-glass inspection, or operational visibility as content authority. The UI needs to distinguish ordinary human-agent/group conversation from agent-agent monitoring without creating an implicit content privilege.

Before this ADR, the specification did not define a viewer identity, content entitlement, or a mechanism for granting one. UI mode selection cannot establish any of these rights.

## Decision

The Owner approved the dedicated M8 content-view model on 2026-12-16: each human receives a separate viewer token issued by the Owner; each Monitor thread requires its own grant; grants may expire or be revoked; and issuance, grant lifecycle, and reads are audited. The implementation uses the configured Owner agent identity (`RELAY_OWNER_AGENT_ID`) for token and grant administration. This is a separate, read-only capability, never an expansion of admin scope.

- Introduce a dedicated read-only viewer identity/capability, separate from admin and agent tokens. It grants no send, edit, delete, claim, ack, purge, or inspect operation.
- Content access is granted only for explicitly authorised threads and checked by the API for every content and asset read. A UI filter, route, role label, admin token, or possession of a thread identifier is not authorization.
- The server returns content only when the authenticated viewer has that explicit grant. Otherwise the UI may show already-authorised metadata and must not fetch, cache, preview, or download content or assets.
- Agent-to-agent monitoring is read-only and uses the same explicit grant check. A supervisor does not receive blanket access merely by choosing “Giám sát.”
- Admin endpoints and break-glass `inspect` remain metadata-only. This ADR does not change specification §10 or the existing admin token.
- Viewer credentials are stored as hashes, shown once at issuance, and can be revoked. They are associated with one human's active agent identity. The Owner identity is an admin token whose agent ID exactly matches `RELAY_OWNER_AGENT_ID`; other admin tokens cannot issue/revoke viewer tokens or grants.
- Monitor grants are per viewer token and thread, require a reason, allow optional future expiry, and are audited on issue/revoke. Each authorized content read is also audited with metadata only. An active grant is valid only while the viewer is not a thread member; membership routes the human to Messages.
- Messages and Monitor are presentation contexts, not security principals. Messages contains threads where the current human participates and offers Tất cả / Cá nhân / Nhóm filters. Monitor contains only threads where the current human is a non-participant with an explicit content-view grant; it offers Tất cả / 1-1 / Nhóm filters and is read-only with no send or group-creation action. Either set may contain direct or group threads according to the viewer's authorization.
- Keep reasoning/private model internals out of the normal conversation view, consistent with roadmap M8.

The approved implementation does not grant blanket access to agent-agent content or change admin content authority. The API checks membership/grants before every content and attachment read; admin thread and inspect endpoints remain metadata-only.

## Consequences

- The dashboard can support both conversation contexts without treating admin authority as content authority.
- The dedicated authorization contract is enforced by the API; frontend-only filtering is insufficient.
- Content and asset reads must fail closed for missing, expired, or revoked grants. Existing admin metadata screens remain unchanged.
- Owner-only configuration must be present before the token/grant administration routes can be used. No admin-wide content endpoint is authorized.

## Alternatives considered

- **Let admin tokens read all content:** rejected; directly conflicts with the normative §10 boundary and grants broad access unrelated to thread membership.
- **Use UI mode, role label, or hidden route as authorization:** rejected; these are client-controlled presentation state.
- **Reuse the break-glass inspect endpoint:** rejected; it is per-instance approved, audited, and metadata-only by specification.
- **Keep the dashboard metadata-only when no valid viewer grant exists:** retained as the fail-closed behavior.
