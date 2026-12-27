/**
 * Thread send policy (Owner decisions 2026-12-27, ADR-0033).
 *
 * - Agent -> agent: the existing allowlist decides (caller checks
 *   `PolicyService.canMessage`); this module never widens it.
 * - Human member -> agent member, agent member -> human member, and
 *   human member -> human member: allowed strictly inside the thread
 *   both already belong to, same tenant, recipient still active.
 *   This is a server policy, separate from adapter trust/quarantine
 *   (which only decides whether a receiving agent processes a message)
 *   and it grants nothing off-thread, no Monitor/admin rights, and no
 *   global trust in any human/agent.
 * - Creating a thread as a human establishes membership, so creation
 *   uses the same facts with `creating: true` instead of membership.
 */
import type { PrincipalKind } from '@kanso-relay/shared';

export interface ThreadSendFacts {
  senderKind: PrincipalKind;
  recipientKind: PrincipalKind;
  sameTenant: boolean;
  /** Both principals are current members of this exact thread. */
  bothMembers: boolean;
  /** Human is creating the thread (membership is being established). */
  creating?: boolean;
  /** Recipient agent active / human org member active & not monitor. */
  recipientActive: boolean;
  /** Sender human org member active & not monitor (agent: authenticated). */
  senderActive: boolean;
  /** Allowlist verdict; only consulted for agent -> agent. */
  allowlistAllows?: boolean;
}

export function canSendInThread(facts: ThreadSendFacts): boolean {
  if (!facts.sameTenant || !facts.senderActive || !facts.recipientActive) {
    return false;
  }
  if (facts.senderKind === 'agent' && facts.recipientKind === 'agent') {
    return facts.bothMembers && facts.allowlistAllows === true;
  }
  if (facts.creating) {
    // Only a human creates a mixed/human thread; an agent may not open
    // a new DM/group with a human (reply-in-thread only).
    return facts.senderKind === 'human';
  }
  return facts.bothMembers;
}
