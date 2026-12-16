# M8.5 Slice 0 — UI/API contract, permission matrix, event semantics

**Status:** implemented as contract foundation (docs + shared types). No UI screen,
no new endpoint, no deploy in this slice.
**Inputs:** `UI-CHOT-M8.md`, `screen-spec-m8.md`, `wireframes-m8.md`,
`plan-phase-trung-gian-ui.md` (PR #26, merged main `116025b`).
**Division:** Hanah team codes; Codex reviews independently; local/deploy support
is Codex's only when needed.

## 1. Phase matrix

| Capability | M8 (done) | M8.5 | M9 |
|---|---|---|---|
| Login | viewer token `kv_` paste | token transition, labelled as transition | SaaS login, password/2FA/session/reset |
| Messages | read-only shell | list/timeline/right-rail on real data, stable state | human compose/send file, create group |
| Monitor | grant-gated read-only, audit | same + documents/activity tabs | unchanged authority model |
| Directory | — | Humans/Agents/Departments read, simple departments | human identity lifecycle |
| Notifications | — | in-app only, Relay events only | push/external only by separate decision |
| Settings | — | Owner grant/token/role/audit UI; Admin scoped only after ADR-0023 approval | human role lifecycle |
| Profile | — | frame + preferences only, no fake security | password/2FA/sessions |
| Search | — | metadata/directory/document metadata only | content search only by separate decision |
| Presence | — | operational status with TTL, unknown when stale | human session presence |

Rule: nothing in M8.5 may present an M9 capability as working. Screens show
"not yet available / M9" state instead of fake controls or fake data.

## 2. Permission matrix (backend-enforced; UI hiding is never the check)

Roles: `owner`, `admin`, `participant`, `viewer` (Monitor-only). Agent tokens
(`ks_`) and viewer tokens (`kv_`) are separate authorities, never interchangeable.

| Action | Owner | Admin | Participant | Viewer |
|---|---|---|---|---|
| Read own participated threads (Messages) | yes | yes | yes | no |
| Read Monitor thread content | with grant | with grant | no (own threads are Messages) | with grant |
| Issue/revoke viewer token | yes | no | no | no |
| Issue/revoke Monitor grant | yes | scoped only, after ADR-0023 approval | no | no |
| Manage roles / agent tokens | yes | no | no | no |
| View audit metadata | yes | scoped metadata only | no | no |
| View Directory | yes | yes | yes | no |
| Download asset | participant or grant | participant or grant | participant | grant |
| Admin metadata inspect | yes | metadata only, never content | no | no |

Invariants: Monitor lists only non-participant threads with an active grant;
revoked/expired grant hides thread and content immediately; admin authority is
not content authority; nobody may grant themselves content access.

## 3. Content boundary — field table

Content = message text/preview/snippet, extracted links, asset bytes/thumbnail,
document file names of a thread. Content is returned only to a participant of
that thread or a viewer with an active Monitor grant for that thread, and
Monitor content reads are audited.

| Field | Source | Who may receive | Audit |
|---|---|---|---|
| thread id/kind/member count | thread row | participant, grant viewer, admin metadata | no |
| member display name/role/department | directory profile | participant, grant viewer | no |
| lastMessagePreview | decrypted last message | participant, grant viewer only | Monitor: yes |
| unreadCount | read marker per identity | the identity itself | no |
| message body/parts | canonical message | participant, grant viewer only | Monitor: yes |
| asset metadata (name/type/size) | asset row | participant, grant viewer only | no |
| asset download/thumbnail | asset storage | participant, grant viewer only | yes |
| activity event (type/actor/time) | Relay event log | participant, grant viewer; admin metadata scoped | no |
| search result title/snippet | metadata index | only if underlying thread is visible to caller | no |
| audit rows | audit log | Owner; Admin scoped metadata | n/a |

No plaintext preview/snippet column or search index over message content in
M8.5. Search covers directory, thread names, and document metadata the caller
may already see; results are permission-filtered before return.

## 4. Activity event semantics (Relay events only)

Activity rows are `<event> · <actor>` with thread/object and time. Only events
the backend actually records may appear; unknown state is shown as unknown,
never inferred.

| Event type | Meaning | Explicitly does NOT mean |
|---|---|---|
| `message.queued` | message accepted into recipient queue | recipient saw it |
| `message.claimed` | recipient client claimed delivery | agent read/understood it |
| `message.acked` | recipient client acked per delivery contract | task accepted, checkpointed, or completed |
| `message.dead_letter` | delivery retries exhausted | work failed |
| `asset.uploaded` / `asset.attached` / `asset.downloaded` | asset lifecycle step recorded | recipient reviewed the file |
| `grant.issued` / `grant.revoked` / `grant.expired` | Monitor grant state change | viewer opened the thread |
| `viewer.opened` | grant viewer read content (audited) | viewer approved anything |
| `thread.created` | thread row created by actor | participants saw or accepted anything |
| `thread.member_added` / `thread.member_removed` | membership change | role/permission beyond membership |
| `token.issued` / `token.revoked` | agent/viewer token lifecycle | token was used |

No work-status labels (nhận việc, checkpoint, hoàn thành, chờ duyệt) in
Activity or Notifications. Notifications use the same event taxonomy, in-app
only, and opening one re-checks grant/participation at open time.

## 5. UI/API read contract (per screen, fields the UI may rely on)

- Conversation list: `threadId, kind (direct|group), title, avatarMembers[]
  (stacked group avatar + count), lastMessagePreview?, lastMessageAt,
  unreadCount?, filter (all|personal|group for Messages; all|direct|group
  for Monitor)`. Labels: Messages Tất cả/Cá nhân/Nhóm; Monitor
  Tất cả/Trực tiếp/Nhóm. Preview omitted (not blanked) when caller lacks
  content access.
- Timeline: `messageId, senderId, senderName, senderRole, sentAt, parts[]
  (text|data|file|image), replyToMessageId?`. Bubble alignment: Messages —
  human right, others left; Monitor direct — coordinator/first participant
  left, other right, fixed per thread; Monitor group — all agents left with
  avatar/name/role. Monitor composer is disabled/read-only.
- Right rail: Info (members, roles, departments, presence, viewer
  permission), Documents (asset metadata + download, filter
  all|image|video|file|link), Activity (compact SaaS rows, event taxonomy
  above). Desktop always shows the rail; mobile opens it as panel/sheet.
- Directory: discriminated union by `kind`. Every entry carries
  `id, displayName, avatar {url?, initials, tone?}, description?, status`.
  Human/agent entries add `role?, presence?` and an optional department link
  `{code, membershipState (member|former_member|not_member),
  appointmentState (appointed|not_appointed)}`. Department entries add
  `code` (one of the 9 Agent Standard codes), `structureState
  (approved|not_approved)`, `activationState (activated|not_activated)`,
  `memberCount`, and `avatarMemberIds[]` for the stacked avatar. The three
  department states are separate fields and must never be collapsed into one
  status: structure approved ≠ department activated ≠ person/agent
  appointed. Departments are seeded idempotently by code; membership grants
  no chat/Monitor/admin rights.
- Presence: `status (active|processing|offline|unknown), observedAt,
  expiresAt`. Stale past TTL renders unknown/offline, never a stale green dot.
  Presence is operational signal only, not productivity monitoring.
- Shared components (Slice 1 builds these): AppShell, SidebarNav (6 menus,
  line icons, no emoji), ConversationList/Item, MessageBubble,
  AttachmentCard, RightRail, ActivityRow, GroupAvatar, StatusDot, FilterTabs,
  Empty/Error/Loading/NoPermission states. Tokens only from
  `color-tokens.css` + `global-tokens.css`; no inline/raw values; shadcn/ui
  is the component base customised by KANSO tokens; UI/UX Pro Max is the
  review skill.

## 6. Slice order after Slice 0

1 tokens/components → 2 shell/list state → 6a Owner grant UI on current
backend → 3 right rail → 4 Directory → 5 notifications/unread → 7 Profile
frame → 8 metadata search/presence → 9 QC. Scoped Admin delegation (6b)
only after ADR-0023 is Owner-approved. Read markers are scoped per identity,
separate from agent ACK.

## 7. Acceptance for Slice 0

- This contract, ADR-0023 draft, and shared types (`packages/shared/src/
  ui-contract.ts`) agree with each other and with PR #26 spec.
- No endpoint, screen, or permission is widened by this slice.
- Open Owner decisions are recorded as open, not silently decided in code:
  ADR-0023 approval is the only blocker for Admin delegation (6b).
