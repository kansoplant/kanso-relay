/**
 * Unified principal helpers (ADR-0033): one place that turns stored
 * principal columns / thread members into the shared PrincipalDto and
 * the canonical DM pair keys, so messaging, queue, viewer and assets
 * never invent their own representation.
 */
import type { PrincipalDto, PrincipalKind } from '@kanso-relay/shared';
import type { ThreadMember } from '../database/entities/thread-member.entity';

export type { PrincipalDto, PrincipalKind };

export interface AgentPrincipalRef {
  kind: 'agent';
  agentId: string;
}

export interface HumanPrincipalRef {
  kind: 'human';
  userId: string;
  organizationId: string;
  displayName: string | null;
  role: string;
}

export type SenderPrincipal = AgentPrincipalRef | HumanPrincipalRef;

export function principalKey(kind: PrincipalKind, id: string): string {
  return `${kind}:${id}`;
}

/** Canonical sorted DM pair keys for two principals. */
export function dmPrincipalPair(
  a: { kind: PrincipalKind; id: string },
  b: { kind: PrincipalKind; id: string },
): [string, string] {
  const keys = [principalKey(a.kind, a.id), principalKey(b.kind, b.id)].sort();
  return [keys[0], keys[1]];
}

export function agentPrincipalDto(agent: {
  id: string;
  handle: string;
  displayName?: string | null;
  title?: string | null;
}): PrincipalDto {
  return {
    kind: 'agent',
    id: agent.id,
    agentId: agent.id,
    userId: null,
    handle: agent.handle,
    displayName: agent.displayName ?? null,
    title: agent.title ?? null,
  };
}

export function humanPrincipalDto(
  userId: string,
  displayName: string | null,
): PrincipalDto {
  return {
    kind: 'human',
    id: userId,
    agentId: null,
    userId,
    handle: null,
    displayName,
    title: null,
  };
}

/** DTO for a thread member row; agent display fields come from the agent. */
export function memberPrincipalDto(
  member: ThreadMember,
  agent?: { handle: string; displayName?: string | null; title?: string | null },
): PrincipalDto {
  if (member.principalKind === 'human' && member.humanUserId) {
    return humanPrincipalDto(member.humanUserId, member.humanDisplayName ?? null);
  }
  return agentPrincipalDto({
    id: member.agentId ?? 'unknown',
    handle: agent?.handle ?? 'unknown',
    displayName: agent?.displayName ?? null,
    title: agent?.title ?? null,
  });
}

export function isHumanMember(member: ThreadMember): boolean {
  return member.principalKind === 'human';
}
