# M8 conversation UI: wireframe and shared components

Status: approved design direction relayed 2026-12-16; documentation only. No UI/API implementation is included in this change.

## Visual direction and color tokens

Use macOS/iOS clarity with Scandinavian Minimalism and the approved KANSO Soft Neutral v1.0 palette. Preserve the palette's original semantic token names and values; do not substitute a generated palette or hard-code colors in components. The canonical Soft Neutral v1.0 token values were not present in the repository when this document was prepared. Add them verbatim from the approved source before UI implementation; this document deliberately does not invent or approximate them.

Apply the UI/UX Pro Max local search guidance for collaboration dashboards and Minimalism & Swiss Style: calm neutral surfaces, clear hierarchy, deliberate whitespace, visible keyboard focus, responsive layouts, reduced motion, and at least 4.5:1 contrast for normal text. Treat this guidance as layout/accessibility advice; KANSO's approved color tokens remain authoritative.

## Main navigation

Persistent primary menu, in this order:

1. **Tin nhắn** — direct conversation view.
2. **Nhóm** — group conversation view.
3. **Giám sát** — agent-agent monitoring view.
4. **Danh bạ** — people and agent directory.
5. **Quản trị** — existing operational/admin surfaces.

Keep the active destination visible and labelled. On narrow screens, put the menu behind an accessible menu button and preserve a clear back path. Directory display roles are descriptive identity data only; they confer no authorization or task-assignment semantics.

## Conversation workspace wireframe

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ KANSO Relay   Tin nhắn | Nhóm | Giám sát | Danh bạ | Quản trị                 │
├─────────────────┬────────────────────────────────────────────┬──────────────┤
│ Conversation    │ Conversation header                         │ Thông tin    │
│ list / people   ├────────────────────────────────────────────┤ Tài liệu     │
│                 │ Timeline                                    │ Hoạt động    │
│                 │                                            │              │
│                 │ typed message bubbles                       │              │
└─────────────────┴────────────────────────────────────────────┴──────────────┘
```

The right information rail has three tabs: **Thông tin**, **Tài liệu**, **Hoạt động**. On smaller screens, show one workspace pane at a time and make the information rail a labelled, keyboard-operable panel. Keep metadata panels visually distinct from message content.

## Shared component tree

```text
AppShell
├── PrimaryNavigation
│   ├── TinNhắnRoute
│   ├── NhómRoute
│   ├── GiámSátRoute
│   ├── DanhBạRoute
│   └── QuảnTrịRoute
└── ConversationWorkspace
    ├── ConversationListPane
    │   ├── DirectConversationRow
    │   └── GroupConversationRow
    ├── ConversationDetailPane
    │   ├── ConversationHeader
    │   └── Timeline
    │       ├── MessageBubble
    │       ├── TextPart
    │       ├── StructuredDataPart
    │       └── AttachmentPart
    └── ConversationInfoRail
        ├── ThôngTinPanel
        ├── TàiLiệuPanel
        └── HoạtĐộngPanel
```

All conversation routes share the workspace, list, timeline, typed-part renderers, and information rail. A route may select its query and presentation config, but it cannot grant access. Components receive only API-authorised data; no hidden content is fetched for a different tab or mode.

## Mode-specific layout

- **Tin nhắn (M8 read-only):** show an authorised direct conversation with readable participant identities and a chronological timeline. Do not render a composer in M8.
- **Nhóm:** show authorised group conversations. In group monitoring, all agent messages align left and each message carries the sender avatar/initials, name, and display role. Keep sender text labels so color/alignment are not the sole identity cues.
- **Giám sát, agent-to-agent 1:1:** render the coordinator's messages as left-side bubbles and the other agent's messages as right-side bubbles. Label both participants in the conversation header and preserve sender labels in the timeline.
- **Giám sát, group:** render every agent message on the left with avatar/initials, name, and display role. Use the same `MessageBubble` and sender header components as other routes, with a group-specific layout configuration.
- **M9 human participation (future):** human messages appear on the right, agent messages on the left, and the composer is introduced only in M9 after its authorization and send behavior is approved. This M8 proposal adds no composer or send/edit/delete controls.

## Component responsibilities

- `ConversationWorkspace` composes the shared panes and selects a route-specific presentation config.
- `ConversationListPane` renders server-returned authorised metadata and owns selection/loading/empty/error states.
- `Timeline` preserves server order and renders typed, untrusted content inertly; it never interprets message content as HTML or executable markup.
- `MessageBubble` provides consistent alignment, sender identity, timestamps, and accessible labels. Alignment is presentation, not authorization.
- `AttachmentPart` shows attachment metadata and downloads only through an authorised Relay request; no permanent storage URL or eager preview fetch.
- `ConversationInfoRail` switches among Thông tin, Tài liệu, and Hoạt động without changing the active conversation's access policy.
- `DanhBạ` rows expose accessible names and descriptive roles; avatars are decorative when the same identity is already text-labelled.
- `QuảnTrị` continues to show operational metadata under existing admin rules. Admin scope does not grant message content.

## Content access and interaction

The Owner approved a dedicated M8 content-view permission. The viewer identity, grant issuer, grant lifecycle/revocation, and audit contract still need specification before implementation. The API must authorize each content and asset read against the explicit thread grant. Menu selection, admin scope, participant display role, and possession of an identifier are not authorization. Until the server contract is implemented, the running dashboard remains metadata-only. Keep reasoning/private model internals out of the normal view.

Support keyboard navigation, visible focus, predictable back navigation, and touch targets of at least 44 × 44 CSS pixels. Provide loading, empty, and failure states. Respect reduced-motion preferences. Do not rely on color alone to convey sender identity or delivery state.
