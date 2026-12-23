/**
 * One alignment rule for timeline bubbles AND the rail Trái/Phải
 * labels (Codex R4) — labels are never derived from member index.
 *
 * - Messenger (mode 'messages'): the viewer's own agent is right,
 *   everyone else left. Without a known own agent among the
 *   members the side is indeterminate, so no label is shown.
 * - Messenger group: own agent right, others left (group).
 * - Monitor: group threads have no sides; on a direct pair the
 *   thread creator is left and the other member right. If the
 *   creator is not one of the two members, no label is shown.
 */
export type ConversationSide = 'left' | 'right' | 'group';

export function timelineSide(args: {
  mode: 'messages' | 'monitor';
  kind: string;
  createdByAgentId?: string | null;
  ownAgentId?: string | null;
  senderAgentId: string;
}): ConversationSide {
  if (args.kind === 'group') {
    return args.mode === 'messages' && args.ownAgentId
      && args.senderAgentId === args.ownAgentId ? 'right' : 'group';
  }
  const anchor = args.mode === 'messages'
    ? args.ownAgentId : args.createdByAgentId;
  // No anchor: side is indeterminate — never invent one (all
  // left/right would contradict the empty rail labels).
  if (!anchor) return 'group';
  if (args.mode === 'messages') {
    return args.senderAgentId === anchor ? 'right' : 'left';
  }
  return args.senderAgentId === anchor ? 'left' : 'right';
}

/**
 * Trái/Phải per member agentId, from the same rule as the
 * timeline; empty when the rule cannot label the pair honestly
 * (group, not a direct pair, unknown own agent / creator).
 */
export function memberSideLabels(args: {
  mode: 'messages' | 'monitor';
  kind: string;
  createdByAgentId?: string | null;
  ownAgentId?: string | null;
  memberAgentIds: string[];
}): Record<string, 'Trái' | 'Phải'> {
  const { memberAgentIds } = args;
  if (args.kind === 'group' || memberAgentIds.length !== 2) return {};
  const anchor = args.mode === 'messages'
    ? args.ownAgentId : args.createdByAgentId;
  if (!anchor || !memberAgentIds.includes(anchor)) return {};
  return Object.fromEntries(memberAgentIds.map((agentId) => [
    agentId,
    timelineSide({ ...args, senderAgentId: agentId }) === 'right'
      ? 'Phải' : 'Trái',
  ]));
}
