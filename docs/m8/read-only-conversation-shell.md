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

Use this persistent primary menu, in this order:

1. **Messages** — threads where the current human participates. Filters: **Tất cả / Cá nhân / Nhóm**.
2. **Monitor** — threads where the current human does not participate, subject to an explicit viewer grant. Filters: **Tất cả / 1-1 / Nhóm**.
3. **Directory** — filters: **Humans / Agents / Departments**.
4. **Notifications**.
5. **Settings**.
6. **Profile**.

Messages is the place for authorised human participation: send to an agent, participate in a group, and create a group when the human has the required permission. M8 itself is read-only; composer and group-creation controls belong to the later human-participation milestone. Monitor is strictly observational: it has no composer, send, edit, delete, or group-creation action. Monitor can include agent-agent or other human conversations only when the current human is not a participant and the explicit viewer grant authorizes the thread. Directory display roles are descriptive identity data only; they confer no authorization or task-assignment semantics.

## Conversation workspace wireframe

```text
┌───────────────┬──────────────────┬─────────────────────────────┬────────────────┐
│ Main menu     │ Thread list      │ Conversation               │ Information    │
├───────────────┼──────────────────┼─────────────────────────────┼────────────────┤
│ Messages      │ Tất cả           │ Header                      │ Thông tin      │
│               │ Cá nhân / Nhóm   │ Timeline + typed bubbles    │ Tài liệu       │
│ Monitor       │ Tất cả           │ Read-only timeline          │ Hoạt động      │
│               │ 1-1 / Nhóm       │                             │                │
│ Directory     │ Humans           │                             │                │
│               │ Agents           │                             │                │
│               │ Departments      │                             │                │
│ Notifications │                 │                             │                │
│ Settings      │                 │                             │                │
│ Profile       │                 │                             │                │
└───────────────┴──────────────────┴─────────────────────────────┴────────────────┘
```

The workspace has three content columns: thread list, conversation timeline, and information rail. The global menu is a separate app-shell navigation rail. The right rail has tabs **Thông tin**, **Tài liệu**, **Hoạt động**. Its content follows the selected thread's access grant; switching tabs does not broaden access. Keep metadata panels visually distinct from message content.

## Shared component tree

```text
AppShell
├── PrimaryNavigation
│   ├── MessagesRoute
│   ├── MonitorRoute
│   ├── DirectoryRoute
│   ├── NotificationsRoute
│   ├── SettingsRoute
│   └── ProfileRoute
└── ConversationWorkspace (Messages | Monitor)
    ├── ThreadFilter (Messages: Tất cả / Cá nhân / Nhóm; Monitor: Tất cả / 1-1 / Nhóm)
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

Messages and Monitor share the workspace, list, timeline, typed-part renderers, and information rail. The filter labels differ by mode. The API supplies only threads authorized for that human and mode; a route or filter can select among returned threads but cannot grant access. Directory, Notifications, Settings, and Profile are separate destinations and do not alter conversation authorization.

## Mode-specific layout

- **Messages:** only conversations where the current human participates, limited to the viewer's thread permissions. **Tất cả / Cá nhân / Nhóm** filters direct human-agent conversations and human-participant groups. M8 displays them read-only. In the later participation milestone, the human's bubbles align right, agent bubbles left, and authorized send/group-creation controls appear here.
- **Monitor:** only conversations where the current human is not a participant and has an explicit content-view grant. **Tất cả / 1-1 / Nhóm** filters the authorized set. It remains read-only with no composer, send, edit, delete, or group-creation action.
- **Monitor, agent-agent 1:1:** render the coordinator's messages as left-side bubbles and the other agent's messages as right-side bubbles. Label both participants in the conversation header and preserve sender labels in the timeline. For other authorised 1:1 conversations outside the current human's membership, keep participant sides stable for the thread and label every sender explicitly.
- **Monitor, group:** render every message on the left with avatar/initials, name, and display role. Keep sender text labels so color/alignment are not the sole identity cues. Use the same `MessageBubble` and sender header components with a group-specific layout configuration.

## Component responsibilities

- `ConversationWorkspace` composes the shared panes and selects a route-specific presentation config.
- `ConversationListPane` renders server-returned authorised metadata and owns selection/loading/empty/error states.
- `Timeline` preserves server order and renders typed, untrusted content inertly; it never interprets message content as HTML or executable markup.
- `MessageBubble` provides consistent alignment, sender identity, timestamps, and accessible labels. Alignment is presentation, not authorization.
- `AttachmentPart` shows attachment metadata and downloads only through an authorised Relay request; no permanent storage URL or eager preview fetch.
- `ConversationInfoRail` switches among Thông tin, Tài liệu, and Hoạt động without changing the active conversation's access policy.
- `Directory` separates Humans, Agents, and Departments; rows expose accessible names and descriptive roles. Avatars are decorative when the same identity is already text-labelled.
- `Notifications`, `Settings`, and `Profile` are separate app destinations. They do not grant access to message content.

## Content access and interaction

The Owner approved a dedicated M8 content-view permission. The viewer identity, grant issuer, grant lifecycle/revocation, and audit contract still need specification before implementation. The API must authorize each content and asset read against the explicit thread grant. Messages requires current-human membership plus its allowed actions; Monitor requires the current human to be a non-participant plus an explicit viewer grant, and is always read-only. Menu selection, admin scope, participant display role, and possession of an identifier are not authorization. Until the server contract is implemented, the running dashboard remains metadata-only. Keep reasoning/private model internals out of the normal view.

## Responsive behavior and acceptance criteria

- At wide desktop widths, show the three workspace columns together beside the app navigation rail.
- At tablet widths, allow the thread list to collapse while keeping a clear selected-thread/back affordance; the information rail may become a labelled panel.
- At phone widths, show one workspace pane at a time. Keep navigation and back behavior predictable; the information rail opens as a labelled, keyboard-operable panel.
- Support keyboard navigation, visible focus, and touch targets of at least 44 × 44 CSS pixels. Respect reduced-motion preferences and provide loading, empty, and failure states.
- Messages never lists a thread unless the current human participates; its actions follow the explicit per-thread permissions.
- Monitor never lists a thread unless the current human is a non-participant with a valid content-view grant. It has no message or group mutation controls.
- All three information tabs and every attachment download enforce the same thread grant. No unauthorized content or asset enters client state or previews.
- Text, structured data, images, and files render safely; untrusted content cannot execute. Refresh/reconnect restores the same ordered timeline.
- Do not rely on color alone to convey sender identity or delivery state. Verify normal-text contrast of at least 4.5:1 against the approved tokens.
