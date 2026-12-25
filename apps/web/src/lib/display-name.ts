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
 * There is no `title` column yet, so a job title is still stored
 * inside `displayName` as "Name — Title" (e.g. "Peter — Content").
 * The UI splits it back out: headers and chat labels show the
 * short name only, the title renders as a subline/tooltip. The
 * backend follow-up (separate scope) is an `agents.title` column
 * + migration, DTO/settings/whoami/directory projections and a
 * backfill splitting existing display names; until then the
 * create form joins its separate name/title fields with the same
 * separator so nothing is lost.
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
  /** Job title split out of "Name — Title"; null when absent. */
  title: string | null;
}

/** Split a stored "Name — Title" display name (em/en dash only,
 *  so hyphenated names stay whole). */
export function splitAgentTitle(
  displayName?: string | null,
): AgentNameParts {
  const full = clean(displayName);
  if (!full) return { name: null, title: null };
  const match = full.match(/^(.+?)\s+[—–]\s+(.+)$/);
  if (!match) return { name: full, title: null };
  return { name: match[1].trim(), title: match[2].trim() };
}

/** Join the create form's separate name/title fields into the
 *  stored display name until the backend `title` column lands. */
export function joinAgentTitle(name: string, title: string): string {
  const shortName = name.trim();
  const jobTitle = title.trim();
  if (!shortName) return jobTitle;
  return jobTitle ? `${shortName} — ${jobTitle}` : shortName;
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
