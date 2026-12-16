# M8 read-only conversation shell: menu and component structure

Status: design proposal; no UI or API implementation in this document.

## Product direction

Use the approved brainstorm direction: macOS/iOS clarity with Scandinavian Minimalism and KANSO Soft Neutral v1.0. The UI/UX Pro Max local search matched “Remote Work/Collaboration Tool” to Soft UI Evolution plus Minimalism & Swiss Style, with calm blue and neutral grey; its style search matched Minimalism & Swiss Style for dashboards. Apply the restrained hierarchy, whitespace, visible focus, keyboard access, and reduced-motion guidance. The exact KANSO Soft Neutral v1.0 token values remain the product palette source of truth; do not replace them with the search tool's sample hex values.

## Navigation

- **Tin nhắn** — human-agent direct conversations and groups, filtered to threads the current viewer may read.
- **Giám sát** — agent-agent conversations only; read-only and filtered by the same server-enforced viewer authorization. No broad content visibility is implied.
- Keep existing operational destinations (Tổng quan, Hàng đợi, Nhật ký kiểm toán) in the primary app navigation. Keep operational metadata views distinct from conversation content.
- On narrow screens, collapse the primary navigation behind a labelled menu button; preserve a visible current-section label and predictable back navigation.

## Shared conversation shell

Both modes use one layout and shared rendering components. Mode configuration supplies the eligible thread query, labels, and participant presentation; it does not supply security decisions.

```text
AppShell
├── PrimaryNavigation
│   ├── Tổng quan
│   ├── Tin nhắn
│   ├── Giám sát
│   ├── Hàng đợi
│   └── Nhật ký kiểm toán
└── ConversationWorkspace (mode: messages | monitor)
    ├── ConversationHeader (mode label, read-only indicator)
    ├── ConversationListPane
    │   ├── DirectConversationRow
    │   └── GroupConversationRow
    └── ConversationDetailPane
        ├── ParticipantHeader
        ├── Timeline
        │   ├── TextPart
        │   ├── StructuredDataPart
        │   └── AttachmentPart (metadata + authorized download)
        └── DeliveryState
```

### Mode-specific presentation

- **Tin nhắn:** list direct human-agent conversations and groups. Group rows show participant avatars/initials, names, and display roles. In a direct conversation, show the human and agent identities in the header.
- **Giám sát, 1:1:** left pane identifies the coordinator; right pane identifies the other agent, with names and display roles. The timeline occupies the shared detail pane.
- **Giám sát, group:** left pane lists all agents with avatar/initials, name, and display role; selecting a conversation opens it in the shared detail pane. Display roles are descriptive identity metadata, not authorization or task assignment.
- Do not add a composer or mutation controls in M8. Do not expose reasoning/private model internals.

## Component responsibilities

- `ConversationWorkspace` selects mode-specific query/presentation configuration and composes shared panes.
- `ConversationListPane` renders only server-returned, authorised metadata; it owns selection and loading/empty/error states.
- `Timeline` preserves server ordering and renders typed, untrusted content as inert text/data. It never interprets content as HTML or executable markup.
- `AttachmentPart` shows metadata and offers download only through an authorized Relay request; no direct storage URL or eager preview fetch.
- `ReadOnlyIndicator` communicates the mode without relying on color alone.
- `ParticipantHeader` and participant rows use accessible names and textual roles; avatars are decorative when names are present.

## Interaction and responsive behavior

- Keyboard-operable navigation, list selection, and back navigation; visible focus at all times.
- Keep touch targets at least 44 × 44 CSS pixels, with clear loading, empty, and failure states.
- At narrow widths show either the list or selected conversation, with a labelled back control; at wider widths use the two-pane workspace.
- Respect reduced-motion preferences. Use motion only to communicate selection or pane transitions.
- Use semantic color tokens from KANSO Soft Neutral v1.0 and verify text contrast of at least 4.5:1 for normal text. Status and role differences must also have text labels.

## Data and security boundary

The frontend receives the authenticated viewer's allowed thread/content results from the API. It does not infer content permission from mode, admin scope, participant display roles, or thread metadata. Unauthorized content, message parts, and asset bytes must not enter client state, browser storage, or previews. The API and grant lifecycle remain governed by proposed ADR-0022 and require Owner approval before implementation.
