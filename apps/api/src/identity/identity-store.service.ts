/**
 * Relay-owned identity store: organization memberships (roles) and
 * the session gate (ADR-0028). Port of the Slice 0 wrappers' Relay
 * store.
 *
 * Roles live here (organization_members), never on the library user
 * and never from the client. Gate state lives in SessionGateService
 * (in-memory by design: a restart clears it and privileged users
 * prove TOTP once again, fail-closed). Gate A assurance is written
 * only after a successful TOTP verify, bound to
 * session+user+org+role, and cleared on revoke/sign-out/
 * absolute-cap/org-switch, on any role/status change, and when the
 * 60-minute inactivity soft lock activates.
 */
import { Injectable } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import {
  isPrivilegedRole,
  systemClock,
  type IdentityClock,
  type MfaMethod,
  type OrganizationMembership,
  type OrganizationRole,
  type PrivilegedGateResult,
} from './identity.types';
import { SessionGateService } from './session-gate.service';

@Injectable()
export class IdentityStoreService {
  /** Gate A assurance + soft lock + Gate B confirmations. */
  readonly sessionGate: SessionGateService;
  private readonly memoryMemberships = new Map<string, OrganizationMembership>();

  constructor(
    private readonly members: Repository<OrganizationMember> | null = null,
    private readonly clock: IdentityClock = systemClock,
    seedMemberships: readonly OrganizationMembership[] = [],
  ) {
    this.sessionGate = new SessionGateService(clock);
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
    // Any role/status change invalidates Gate A assurance and
    // pending Gate B confirmations for every session of the user.
    if (!existing || existing.role !== membership.role || existing.status !== membership.status) {
      this.sessionGate.clearUserAssurance(membership.userId);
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

  // ---- Gate A: per-session MFA assurance + soft lock ------------

  /** Record assurance after a verified code (also unlocks). */
  recordAssurance(
    sessionId: string,
    input: {
      userId: string;
      organizationId: string;
      role: OrganizationRole;
      method: MfaMethod;
    },
  ): void {
    this.sessionGate.recordAssurance(sessionId, input);
  }

  /**
   * Owner/Admin need verified TOTP plus Gate A assurance proved in
   * this very session, whatever the sign-in method (Google sign-in
   * creates no Relay assurance, spec §4.2). Privileged without
   * verified TOTP is enroll-only. The 60-minute inactivity soft
   * lock is evaluated first for lockable sessions, so a locked
   * session reports `session_locked_inactivity` and no content
   * route opens until a code unlocks it. No membership means no
   * authority at all; non-privileged members otherwise pass.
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
    const lock = this.sessionGate.checkInactivity({
      sessionId: input.sessionId,
      userId: input.userId,
      role: membership.role,
      totpVerified: input.totpVerified,
    });
    if (lock.locked) {
      return {
        ok: false,
        code: 'session_locked_inactivity',
        justLocked: lock.justLocked,
        ...base,
      };
    }
    if (!isPrivilegedRole(membership.role)) {
      return { ok: true, code: 'ok', ...base };
    }
    if (!input.totpVerified) {
      return { ok: false, code: 'totp_enrollment_required', ...base };
    }
    const assured = this.sessionGate.hasAssurance(
      input.sessionId,
      input.userId,
      membership.organizationId,
      membership.role,
    );
    return assured
      ? { ok: true, code: 'ok', ...base }
      : { ok: false, code: 'step_up_required', ...base };
  }
}
