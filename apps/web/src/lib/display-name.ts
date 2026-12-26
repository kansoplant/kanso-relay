/**
 * Friendly display names (M8.6 PR2) and agent titles
 * (Owner 2026-12-25).
 *
 * Viewer/participant projections carry `displayName` (e.g. "Hanah")
 * next to the handle (e.g. "muse-hanah"). The label shown in chat is
 * the display name; when it is missing/blank, or when two people in
 * the same conversation share it, fall back to `@handle` so senders
 * stay distinguishable. Admin metadata-only views never receive
 * display names and keep showing handles as-is.
 *
 * The job title is its own field (`agents.title`, Owner
 * 2026-12-25): the name is the main line and the title a
 * small subline in agent/conversation lists and the chat
 * header (Owner 2026-12-26); chat bubbles keep the short
 * name only. Rows written before
 * the column existed stored "Name — Title" (or, on the
 * trial, "Hanah - Chief Agent" with a plain hyphen and
 * `title` still null) inside `displayName`; the migration
 * backfilled the em-dash rows, and `splitAgentTitle`
 * remains only as a display fallback for any legacy joined
 * value that still arrives, never as the storage format.
 */
export interface NamedPerson {
  agentId?: string;
  handle: string;
  displayName?: string | null;
}

function clean(name?: string | null): string | null {
  const trimmed = name?.trim();
  return trimmed ? trimmed : null;
}

export interface AgentNameParts {
  /** Short name for headers/labels; null when no display name. */
  name: string | null;
  /** Job title; null when absent. */
  title: string | null;
}

/** Split a stored "Name — Title" / "Name - Title" display
 *  name. The dash must be space-separated, so hyphenated
 *  names ("Mary-Jane") stay whole. */
export function splitAgentTitle(
  displayName?: string | null,
): AgentNameParts {
  const full = clean(displayName);
  if (!full) return { name: null, title: null };
  const match = full.match(/^(.+?)\s+[-—–]\s+(.+)$/);
  if (!match) return { name: full, title: null };
  return { name: match[1].trim(), title: match[2].trim() };
}

/** Name/title for display: the real `title` field wins; the
 *  legacy "Name — Title" split only fills in when no title
 *  is stored, so a backfilled row renders exactly as saved. */
export function agentNameParts(
  displayName?: string | null,
  title?: string | null,
): AgentNameParts {
  const jobTitle = clean(title);
  if (jobTitle) {
    // Transitional row: title backfilled but the joined name
    // not yet cleaned — drop the duplicated suffix only when
    // it is exactly the stored title, never guess otherwise.
    const split = splitAgentTitle(displayName);
    const name = split.title?.toLocaleLowerCase()
      === jobTitle.toLocaleLowerCase()
      ? split.name : clean(displayName);
    return { name, title: jobTitle };
  }
  return splitAgentTitle(displayName);
}

/** Short name only, for cramped headers and chat labels. */
function shortName(displayName?: string | null): string | null {
  return splitAgentTitle(displayName).name;
}

/** Label for one person given the display names used by their peers. */
export function personLabel(person: NamedPerson, peerNames: Iterable<string> = []): string {
  const name = shortName(person.displayName);
  if (!name) return `@${person.handle}`;
  const key = name.toLocaleLowerCase();
  for (const peer of peerNames) {
    if (peer.trim().toLocaleLowerCase() === key) return `@${person.handle}`;
  }
  return name;
}

export interface ThreadMemberNames {
  agentId: string;
  agentHandle: string;
  agentDisplayName?: string | null;
  agentTitle?: string | null;
}

/** agentId -> chat label for every member, duplicates -> `@handle`. */
export function memberLabels(members: ThreadMemberNames[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const name = shortName(member.agentDisplayName);
    if (name) {
      const key = name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const labels = new Map<string, string>();
  for (const member of members) {
    const name = shortName(member.agentDisplayName);
    const duplicate = name !== null
      && (counts.get(name.toLocaleLowerCase()) ?? 0) > 1;
    // Field absent = admin metadata projection: keep the plain handle.
    // Field present but null/duplicate = viewer fallback `@handle`.
    labels.set(member.agentId, name && !duplicate
      ? name
      : 'agentDisplayName' in member ? `@${member.agentHandle}` : member.agentHandle);
  }
  return labels;
}

/** Ordered member labels for a conversation title / avatar stack. */
export function memberLabelList(members: ThreadMemberNames[]): string[] {
  const labels = memberLabels(members);
  return members.map((m) => labels.get(m.agentId) ?? `@${m.agentHandle}`);
}

export interface ThreadNameTitle {
  /** Main line: counterpart (DM participant) or member labels. */
  name: string;
  /** Small subline job title(s); null = caller shows its meta. */
  title: string | null;
  /** Labels for the avatar (single counterpart or every member). */
  memberNames: string[];
}

/**
 * Name/title lines for the conversation list and chat header
 * (docs/visual/agent-name-title-lines.md). A DM participant
 * sees the other agent only; an observer (Monitor, no own
 * agent) keeps both names, and the subline pairs each title
 * with its owner ("Hanah: Chief Agent · Peter: Content…")
 * so a lone title can never be read as the other agent's.
 * Groups keep every name and no title line — per-member
 * titles live in the info rail, not crammed into the row.
 */
export function threadNameTitle(
  members: ThreadMemberNames[],
  kind: 'dm' | 'group',
  ownAgentId?: string | null,
): ThreadNameTitle {
  const labels = memberLabels(members);
  const labelOf = (m: ThreadMemberNames) =>
    labels.get(m.agentId) ?? `@${m.agentHandle}`;
  const titleOf = (m: ThreadMemberNames) =>
    agentNameParts(m.agentDisplayName, m.agentTitle).title;
  if (kind === 'dm' && ownAgentId) {
    const other = members.find((m) => m.agentId !== ownAgentId);
    if (other && members.some((m) => m.agentId === ownAgentId)) {
      return {
        name: labelOf(other), title: titleOf(other),
        memberNames: [labelOf(other)],
      };
    }
  }
  const memberNames = members.map(labelOf);
  const paired = kind === 'dm'
    ? members.flatMap((m) => {
      const title = titleOf(m);
      return title ? [`${labelOf(m)}: ${title}`] : [];
    })
    : [];
  return {
    name: memberNames.join(', '),
    title: paired.length ? paired.join(' · ') : null,
    memberNames,
  };
}

/**
 * Sender label for a message bubble. Uses the member label when the
 * sender is still a member; otherwise resolves the projected sender
 * display name against member names for the duplicate fallback.
 */
export function senderLabel(
  sender: { senderAgentId: string; senderHandle: string; senderDisplayName?: string | null },
  members: ThreadMemberNames[],
): string {
  const member = members.find((m) => m.agentId === sender.senderAgentId);
  if (member) return memberLabels(members).get(member.agentId) ?? `@${member.agentHandle}`;
  return personLabel(
    { handle: sender.senderHandle, displayName: sender.senderDisplayName },
    members.map((m) => shortName(m.agentDisplayName)).filter((n): n is string => n !== null),
  );
}
