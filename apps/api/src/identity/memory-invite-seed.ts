/**
 * Seeded-thread metadata for the memory invite store (tests only):
 * picker title/kind/members for Slice 3 grant tests.
 */
import { randomUUID } from 'node:crypto';

export interface SeedThreadMeta {
  kind: 'dm' | 'group';
  title: string;
  updatedAt: Date;
  members: Array<{ agentId: string; handle: string; displayName: string | null }>;
}

export interface ActivatedGrant {
  id: string;
  organizationId: string;
  userId: string;
  threadId: string;
  expiresAt: Date | null;
  grantedByUserId: string | null;
  reason: string | null;
  revokedAt: Date | null;
  revokedByUserId: string | null;
  createdAt: Date;
}

export function buildSeedThreadMeta(meta?: Partial<SeedThreadMeta>): SeedThreadMeta {
  const members = meta?.members ?? [
    { agentId: randomUUID(), handle: 'muse-hanah', displayName: 'Hanah' },
    { agentId: randomUUID(), handle: 'muse-peter', displayName: 'Peter' },
  ];
  return {
    kind: meta?.kind ?? 'dm',
    title: meta?.title ?? members.map((m) => m.displayName ?? m.handle).join(', '),
    updatedAt: meta?.updatedAt ?? new Date(),
    members,
  };
}
