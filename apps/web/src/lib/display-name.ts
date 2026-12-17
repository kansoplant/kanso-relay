/**
 * Friendly display names (M8.6 PR2).
 *
 * Viewer/participant projections carry `displayName` (e.g. "Hanah")
 * next to the handle (e.g. "muse-hanah"). The label shown in chat is
 * the display name; when it is missing/blank, or when two people in
 * the same conversation share it, fall back to `@handle` so senders
 * stay distinguishable. Admin metadata-only views never receive
 * display names and keep showing handles as-is.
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

/** Label for one person given the display names used by their peers. */
export function personLabel(person: NamedPerson, peerNames: Iterable<string> = []): string {
  const name = clean(person.displayName);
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
    const name = clean(member.agentDisplayName);
    if (name) {
      const key = name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const labels = new Map<string, string>();
  for (const member of members) {
    const name = clean(member.agentDisplayName);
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
    members.map((m) => clean(m.agentDisplayName)).filter((n): n is string => n !== null),
  );
}
