/**
 * One alignment rule for timeline bubbles AND the rail Trái/Phải
 * labels (Codex R4) — labels are never derived from member index.
 *
 * Principals are keyed `agent:<id>` / `human:<userId>`
 * (ADR-0033); the legacy agent-id arguments remain as shorthand
 * for agent principals.
 *
 * - Messenger (mode 'messages'): the viewer's own principal
 *   (agent or human) is right, everyone else left. Without a
 *   known own principal among the members the side is
 *   indeterminate, so no label is shown.
 * - Messenger group: own principal right, others left (group).
 * - Monitor: group threads have no sides; on a direct pair the
 *   thread creator is left and the other member right. If the
 *   creator is not one of the two members, no label is shown.
 */
export type ConversationSide = 'left' | 'right' | 'group';

/** Principal key for a message sender DTO (legacy-safe). */
export function senderPrincipalKey(message: {
  sender?: { kind: string; id: string };
  senderUserId?: string | null;
  senderAgentId?: string | null;
}): string {
  if (message.sender) return `${message.sender.kind}:${message.sender.id}`;
  return message.senderUserId
    ? `human:${message.senderUserId}`
    : `agent:${message.senderAgentId ?? ''}`;
}

interface SideArgs {
  mode: 'messages' | 'monitor';
  kind: string;
  createdByAgentId?: string | null;
  createdByUserId?: string | null;
  ownAgentId?: string | null;
  ownUserId?: string | null;
}

function ownKey(args: SideArgs): string | null {
  if (args.ownUserId) return `human:${args.ownUserId}`;
  return args.ownAgentId ? `agent:${args.ownAgentId}` : null;
}

function creatorKey(args: SideArgs): string | null {
  if (args.createdByUserId) return `human:${args.createdByUserId}`;
  return args.createdByAgentId
    ? `agent:${args.createdByAgentId}` : null;
}

export function timelineSide(args: SideArgs & {
  senderAgentId?: string | null;
  senderUserId?: string | null;
  /** Full principal key; wins over the legacy id fields. */
  senderPrincipalKey?: string;
}): ConversationSide {
  const sender = args.senderPrincipalKey
    ?? (args.senderUserId ? `human:${args.senderUserId}`
      : `agent:${args.senderAgentId ?? ''}`);
  if (args.kind === 'group') {
    return args.mode === 'messages' && ownKey(args)
      && sender === ownKey(args) ? 'right' : 'group';
  }
  const anchor = args.mode === 'messages'
    ? ownKey(args) : creatorKey(args);
  // No anchor: side is indeterminate — never invent one (all
  // left/right would contradict the empty rail labels).
  if (!anchor) return 'group';
  if (args.mode === 'messages') {
    return sender === anchor ? 'right' : 'left';
  }
  return sender === anchor ? 'left' : 'right';
}

/**
 * Trái/Phải per member principal key, from the same rule as
 * the timeline; empty when the rule cannot label the pair
 * honestly (group, not a direct pair, unknown own principal /
 * creator). Legacy callers pass memberAgentIds and get
 * agent-id keys back.
 */
export function memberSideLabels(args: SideArgs & {
  memberAgentIds?: string[];
  memberPrincipalKeys?: string[];
}): Record<string, 'Trái' | 'Phải'> {
  const keys = args.memberPrincipalKeys
    ?? (args.memberAgentIds ?? []).map((id) => `agent:${id}`);
  const outKeys = args.memberPrincipalKeys ?? args.memberAgentIds ?? [];
  if (args.kind === 'group' || keys.length !== 2) return {};
  const anchor = args.mode === 'messages'
    ? ownKey(args) : creatorKey(args);
  if (!anchor || !keys.includes(anchor)) return {};
  return Object.fromEntries(keys.map((key, index) => [
    outKeys[index],
    timelineSide({ ...args, senderPrincipalKey: key }) === 'right'
      ? 'Phải' : 'Trái',
  ]));
}
