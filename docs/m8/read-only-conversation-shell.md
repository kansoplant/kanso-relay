# M8 conversation UI: wireframe and shared components

Status: approved design direction relayed 2026-12-16; documentation only. No UI/API implementation is included in this change.

## Visual direction and color tokens

Use macOS/iOS clarity with Scandinavian Minimalism and the approved KANSO Soft Neutral v1.0 palette. Preserve the palette's original semantic token names and values; do not substitute a generated palette or hard-code colors in components.

```css
/* KANSO Soft Neutral v1.0 */
/* Light Theme — Color Tokens */

:root {
  color-scheme: light;

  /* Brand */
  --primary-900: #193B32;
  --primary-700: #285446;
  --primary-600: #326653;
  --primary-200: #C9DED2;
  --primary-100: #E4EEE7;

  /* Background & Surface */
  --bg-canvas: #F7F8F7;
  --bg-surface: #FFFFFF;
  --bg-sidebar: #F0F3F2;
  --bg-subtle: #EDF0EE;
  --bg-hover: #E9EEEB;
  --bg-selected: #DFEAE3;

  /* Text */
  --text-primary: #24332D;
  --text-secondary: #53645C;
  --text-muted: #79867F;
  --text-inverse: #FFFFFF;

  /* Border & Divider */
  --border-default: #DDE4DF;
  --border-strong: #CCD6D0;
  --border-focus: #326653;

  /* Interactive */
  --action-primary: #285446;
  --action-primary-hover: #193B32;
  --action-secondary: #E4EEE7;
  --action-secondary-hover: #C9DED2;
  --action-disabled: #E4E7E5;

  /* Semantic Foreground */
  --status-success: #32815C;
  --status-warning: #B48A3D;
  --status-error: #B95353;
  --status-info: #527C98;
  --status-offline: #9AA39E;

  /* Semantic Background */
  --status-success-bg: #E5F1E9;
  --status-warning-bg: #F6EFDF;
  --status-error-bg: #F7E8E8;
  --status-info-bg: #E6EEF4;
  --status-offline-bg: #EDF0EE;

  /* Chat */
  --message-incoming: #EEF1EF;
  --message-outgoing: #E0EBE3;
  --message-observer-left: #EEF1EF;
  --message-observer-right: #E0EBE3;
  --message-group: #EEF1EF;
  --message-system: #F0F3F2;

  /* Avatar */
  --avatar-sage: #D5E3D8;
  --avatar-blue: #DCE5EB;
  --avatar-sand: #EAE1D5;
  --avatar-lavender: #E5DFEB;
  --avatar-neutral: #E4E7E5;

  /* Overlay */
  --overlay-backdrop: rgba(25, 59, 50, 0.28);
}
```

Apply the UI/UX Pro Max local search guidance for collaboration dashboards and Minimalism & Swiss Style: calm neutral surfaces, clear hierarchy, deliberate whitespace, visible keyboard focus, responsive layouts, reduced motion, and at least 4.5:1 contrast for normal text. KANSO's approved color tokens remain authoritative.

## Main navigation

Persistent primary menu, in this order:

1. **Tin nhắn** — human-agent direct and group conversations.
2. **Giám sát** — agent-agent direct and group conversations.
3. **Danh bạ** — people and agent directory.
4. **Quản trị** — existing operational/admin surfaces.

Both **Tin nhắn** and **Giám sát** provide an in-screen filter with **Tất cả / 1-1 / Nhóm**. Human-participant groups belong under Tin nhắn; agent-only groups belong under Giám sát. Keep the active destination visible and labelled. On narrow screens, put the menu behind an accessible menu button and preserve a clear back path. Directory display roles are descriptive identity data only; they confer no authorization or task-assignment semantics.

## Conversation workspace wireframe

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│ KANSO Relay   Tin nhắn | Giám sát | Danh bạ | Quản trị                   │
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
│   ├── GiámSátRoute
│   ├── DanhBạRoute
│   └── QuảnTrịRoute
└── ConversationWorkspace
    ├── ConversationTypeFilter (Tất cả | 1-1 | Nhóm)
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

Tin nhắn and Giám sát share the workspace, filter, list, timeline, typed-part renderers, and information rail. Each route scopes its filter to its own participant class: human-agent conversations and human-participant groups under Tin nhắn; agent-agent direct and group conversations under Giám sát. A route or filter may select a query and presentation config, but it cannot grant access. Components receive only API-authorised data; no hidden content is fetched for a different tab or mode.

## Mode-specific layout

- **Tin nhắn (M8 read-only):** the **Tất cả / 1-1 / Nhóm** filter covers authorised human-agent direct conversations and groups with human participants. Do not render a composer in M8.
- **Giám sát, agent-to-agent 1:1:** render the coordinator's messages as left-side bubbles and the other agent's messages as right-side bubbles. Label both participants in the conversation header and preserve sender labels in the timeline.
- **Giám sát:** the **Tất cả / 1-1 / Nhóm** filter covers authorised agent-agent direct conversations and agent-only groups. In an agent-only group, render every message on the left with avatar/initials, name, and display role. Keep sender text labels so color/alignment are not the sole identity cues. Use the same `MessageBubble` and sender header components with a group-specific layout configuration.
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
