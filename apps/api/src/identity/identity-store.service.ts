/**
 * Relay-owned identity store: organization memberships (roles) and
 * step-up proofs. Port of the Slice 0 wrappers' Relay store.
 *
 * Roles live here (organization_members), never on the library user
 * and never from the client. Step-up proofs are in-memory by design:
 * a restart clears them and privileged users simply step up again
 * (fail-closed). Proof lifecycle: written only after a successful
 * TOTP verify, bound to session+user+org+role, cleared on
 * revoke/sign-out/absolute-cap/org-switch, and every proof of a user
 * is cleared on any role change (spec §7).
 */
import { Injectable } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import {
  STEP_UP_FRESH_MS,
  isPrivilegedRole,
  systemClock,
  type IdentityClock,
  type OrganizationMembership,
  type OrganizationRole,
  type PrivilegedGateResult,
  type StepUpProof,
} from './identity.types';

@Injectable()
export class IdentityStoreService {
  private readonly stepUp = new Map<string, StepUpProof>();
  private readonly memoryMemberships = new Map<string, OrganizationMembership>();

  constructor(
    private readonly members: Repository<OrganizationMember> | null = null,
    private readonly clock: IdentityClock = systemClock,
    seedMemberships: readonly OrganizationMembership[] = [],
  ) {
    for (const seed of seedMemberships) {
      this.memoryMemberships.set(this.key(seed.organizationId, seed.userId), { ...seed });
    }
  }

  private key(organizationId: string, userId: string): string {
    return `${organizationId}:${userId}`;
  }

  async listMemberships(userId: string): Promise<OrganizationMembership[]> {
    if (this.members) {
      const rows = await this.members.find({ where: { userId } });
      return rows.map((row) => ({
        organizationId: row.organizationId,
        userId: row.userId,
        role: row.role,
        status: row.status,
      }));
    }
    return [...this.memoryMemberships.values()]
      .filter((m) => m.userId === userId)
      .map((m) => ({ ...m }));
  }

  /** All memberships of one organization (member list, Slice 2). */
  async listOrganizationMembers(
    organizationId: string,
  ): Promise<OrganizationMembership[]> {
    if (this.members) {
      const rows = await this.members.find({
        where: { organizationId },
        order: { createdAt: 'ASC' },
      });
      return rows.map((row) => ({
        organizationId: row.organizationId,
        userId: row.userId,
        role: row.role,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
      }));
    }
    return [...this.memoryMemberships.values()]
      .filter((m) => m.organizationId === organizationId)
      .map((m) => ({ ...m, createdAt: m.createdAt ?? null }));
  }

  async getMembership(
    organizationId: string,
    userId: string,
  ): Promise<OrganizationMembership | null> {
    const all = await this.listMemberships(userId);
    return all.find((m) => m.organizationId === organizationId) ?? null;
  }

  /** Create/update a membership (invite accept, admin role change). */
  async upsertMembership(membership: OrganizationMembership): Promise<void> {
    const existing = await this.getMembership(
      membership.organizationId,
      membership.userId,
    );
    if (this.members) {
      if (existing) {
        await this.members.update(
          { organizationId: membership.organizationId, userId: membership.userId },
          { role: membership.role, status: membership.status },
        );
      } else {
        const row = { ...membership, createdAt: undefined };
        await this.members.save(this.members.create(row));
      }
    } else {
      this.memoryMemberships.set(
        this.key(membership.organizationId, membership.userId),
        { ...membership },
      );
    }
    // Any role/status change invalidates existing step-up proofs.
    if (!existing || existing.role !== membership.role || existing.status !== membership.status) {
      this.clearUserStepUps(membership.userId);
    }
  }

  async setRole(
    organizationId: string,
    userId: string,
    role: OrganizationRole,
  ): Promise<void> {
    const existing = await this.getMembership(organizationId, userId);
    await this.upsertMembership({
      organizationId,
      userId,
      role,
      status: existing?.status ?? 'active',
    });
  }

  // ---- Wrapper 2: step-up binding -------------------------------------

  recordStepUp(
    sessionId: string,
    proof: Omit<StepUpProof, 'at'>,
  ): void {
    this.stepUp.set(sessionId, { ...proof, at: this.clock.now() });
  }

  /**
   * Fresh only for the same session, user, organization and role as
   * at verify time. Client claims are never read here.
   */
  hasFreshStepUp(
    sessionId: string,
    userId: string,
    organizationId: string,
    role: OrganizationRole,
  ): boolean {
    const proof = this.stepUp.get(sessionId);
    if (!proof) return false;
    if (this.clock.now() - proof.at > STEP_UP_FRESH_MS) return false;
    return (
      proof.userId === userId &&
      proof.organizationId === organizationId &&
      proof.role === role
    );
  }

  clearStepUp(sessionId: string): void {
    this.stepUp.delete(sessionId);
  }

  clearUserStepUps(userId: string): void {
    for (const [sessionId, proof] of this.stepUp) {
      if (proof.userId === userId) this.stepUp.delete(sessionId);
    }
  }

  // ---- Wrapper 3: privileged gate --------------------------------------

  /**
   * Owner/admin need verified TOTP + fresh Relay step-up whatever the
   * sign-in method (Google sign-in skips library TOTP, spec §4.2).
   * Privileged without verified TOTP is enroll-only. No membership
   * means no authority at all; non-privileged members pass.
   */
  privilegedGate(input: {
    sessionId: string;
    userId: string;
    membership: OrganizationMembership | null;
    totpVerified: boolean;
  }): PrivilegedGateResult {
    const { membership } = input;
    if (!membership) {
      return { ok: false, code: 'no_membership', role: null, organizationId: null };
    }
    const base = { role: membership.role, organizationId: membership.organizationId };
    if (membership.status !== 'active') {
      return { ok: false, code: 'account_locked', ...base };
    }
    if (!isPrivilegedRole(membership.role)) {
      return { ok: true, code: 'ok', ...base };
    }
    if (!input.totpVerified) {
      return { ok: false, code: 'totp_enrollment_required', ...base };
    }
    const fresh = this.hasFreshStepUp(
      input.sessionId,
      input.userId,
      membership.organizationId,
      membership.role,
    );
    return fresh
      ? { ok: true, code: 'ok', ...base }
      : { ok: false, code: 'step_up_required', ...base };
  }
}
