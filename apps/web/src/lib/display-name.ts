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
 *
 * Human principals (ADR-0033) have no handle: their label is
 * the display name the server projected, or a generic
 * "Người dùng" when the projection carries none (admin
 * metadata view strips it). A human is never labelled with a
 * fabricated `@handle`.
 */
import type { PrincipalDto } from '@kanso-relay/shared';

export interface NamedPerson {
  agentId?: string;
  /** Null for human principals (ADR-0033). */
  handle: string | null;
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
  if (!name) return person.handle ? `@${person.handle}` : 'Người dùng';
  const key = name.toLocaleLowerCase();
  for (const peer of peerNames) {
    if (peer.trim().toLocaleLowerCase() === key) {
      return person.handle ? `@${person.handle}` : name;
    }
  }
  return name;
}

export interface ThreadMemberNames {
  /** Unified principal (ADR-0033); absent only in legacy fixtures. */
  principal?: PrincipalDto;
  agentId?: string | null;
  agentHandle?: string | null;
  userId?: string | null;
  agentDisplayName?: string | null;
  agentTitle?: string | null;
}

/** Stable principal key: `agent:<id>` / `human:<userId>`. */
export function memberPrincipalKey(member: ThreadMemberNames): string {
  if (member.principal) {
    return `${member.principal.kind}:${member.principal.id}`;
  }
  if (member.userId) return `human:${member.userId}`;
  return `agent:${member.agentId ?? ''}`;
}

function memberDisplayName(member: ThreadMemberNames): string | null {
  return member.principal?.displayName ?? member.agentDisplayName ?? null;
}

function memberHandle(member: ThreadMemberNames): string | null {
  return member.principal?.handle ?? member.agentHandle ?? null;
}

function memberFallbackLabel(member: ThreadMemberNames): string {
  const handle = memberHandle(member);
  if (!handle) return 'Người dùng';
  // Field absent = admin metadata projection: keep the plain
  // handle. Field present but null/duplicate = `@handle`.
  return 'agentDisplayName' in member ? `@${handle}` : handle;
}

/**
 * Principal key -> chat label for every member, duplicates ->
 * `@handle` (agents) or the shared name (humans, no handle).
 * Agent members also keep their bare agentId as an alias key
 * for disposition lookups by recipientAgentId.
 */
export function memberLabels(members: ThreadMemberNames[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const member of members) {
    const name = shortName(memberDisplayName(member));
    if (name) {
      const key = name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const labels = new Map<string, string>();
  for (const member of members) {
    const name = shortName(memberDisplayName(member));
    const duplicate = name !== null
      && (counts.get(name.toLocaleLowerCase()) ?? 0) > 1;
    const label = name && (!duplicate || !memberHandle(member))
      ? name : memberFallbackLabel(member);
    labels.set(memberPrincipalKey(member), label);
    const agentId = member.principal?.agentId ?? member.agentId;
    if (agentId) labels.set(agentId, label);
  }
  return labels;
}

/** Ordered member labels for a conversation title / avatar stack. */
export function memberLabelList(members: ThreadMemberNames[]): string[] {
  const labels = memberLabels(members);
  return members.map((m) =>
    labels.get(memberPrincipalKey(m)) ?? memberFallbackLabel(m));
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
 * (agent via ownAgentId, human via ownUserId) sees the other
 * member only; an observer (Monitor, no own principal) keeps
 * both names, and the subline pairs each title with its owner
 * ("Hanah: Chief Agent · Peter: Content…") so a lone title
 * can never be read as the other member's. Groups keep every
 * name and no title line — per-member titles live in the
 * info rail, not crammed into the row.
 */
export function threadNameTitle(
  members: ThreadMemberNames[],
  kind: 'dm' | 'group',
  ownAgentId?: string | null,
  ownUserId?: string | null,
): ThreadNameTitle {
  const labels = memberLabels(members);
  const labelOf = (m: ThreadMemberNames) =>
    labels.get(memberPrincipalKey(m)) ?? memberFallbackLabel(m);
  const titleOf = (m: ThreadMemberNames) =>
    agentNameParts(
      memberDisplayName(m),
      m.principal?.title ?? m.agentTitle).title;
  const ownKey = ownUserId ? `human:${ownUserId}`
    : ownAgentId ? `agent:${ownAgentId}` : null;
  if (kind === 'dm' && ownKey) {
    const other = members.find(
      (m) => memberPrincipalKey(m) !== ownKey);
    if (other && members.some(
      (m) => memberPrincipalKey(m) === ownKey)) {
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
  sender: {
    sender?: PrincipalDto;
    senderAgentId?: string | null;
    senderHandle?: string | null;
    senderUserId?: string | null;
    senderDisplayName?: string | null;
  },
  members: ThreadMemberNames[],
): string {
  const senderKey = sender.sender
    ? `${sender.sender.kind}:${sender.sender.id}`
    : sender.senderUserId ? `human:${sender.senderUserId}`
      : `agent:${sender.senderAgentId ?? ''}`;
  const member = members.find(
    (m) => memberPrincipalKey(m) === senderKey);
  if (member) {
    return memberLabels(members).get(memberPrincipalKey(member))
      ?? memberFallbackLabel(member);
  }
  return personLabel(
    {
      handle: sender.sender?.handle ?? sender.senderHandle ?? null,
      displayName: sender.senderDisplayName
        ?? sender.sender?.displayName,
    },
    members.map((m) => shortName(memberDisplayName(m)))
      .filter((n): n is string => n !== null),
  );
}
