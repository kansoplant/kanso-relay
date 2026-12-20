/**
 * M9 Slice 2 invite/member types + stable error codes.
 *
 * State machine (human_invites.status):
 *   pending --accept--> accepted   (terminal)
 *   pending --revoke--> revoked    (terminal; grants + outbox cancelled)
 *   pending --expiry--> expired    (terminal; lazy transition on touch,
 *                                   grants + outbox cancelled)
 *   pending --resend--> pending    (token rotated, expiry = now + 7d,
 *                                   old token + old outbox invalidated)
 * No other transition exists; terminal states never revive. A fresh
 * invite for the same (organization, email) is a new row.
 *
 * Authority (Owner chốt, Slice 2): the Owner invites admin /
 * participant / monitor (admin invites need the privileged gate,
 * i.e. verified TOTP + fresh step-up); a delegated Admin invites
 * participant / monitor only and may resend/revoke only those;
 * role `owner` is never accepted from a client. Pre-assigned thread
 * grants stay Owner-only until ADR-0023 is approved.
 */
import { RelayApiError } from '../common/errors';
import { HttpStatus } from '@nestjs/common';
import type { OrganizationRole } from './identity.types';

export const INVITE_TTL_MS = 7 * 24 * 3600 * 1000;
export const INVITE_BINDING_TTL_MS = 10 * 60 * 1000;
export const MAX_INVITE_GRANTS = 50;
export const MAIL_OUTBOX_MAX_ATTEMPTS = 5;
/** Bounded retry backoff per failed attempt (minutes). */
export const MAIL_OUTBOX_BACKOFF_MINUTES = [1, 5, 15, 60, 240] as const;

export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';
export type InvitableRole = Exclude<OrganizationRole, 'owner'>;
export type MailOutboxStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'cancelled';

export interface InviteRecord {
  id: string;
  organizationId: string;
  email: string;
  role: InvitableRole;
  tokenHash: string;
  invitedByUserId: string | null;
  status: InviteStatus;
  expiresAt: Date;
  acceptedAt: Date | null;
  acceptedUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InviteGrantRecord {
  inviteId: string;
  organizationId: string;
  threadId: string;
  expiresAt: Date | null;
}

export type MailOutboxKind = 'invite' | 'password-reset';

export interface MailOutboxRecord {
  id: string;
  /** Null for password-reset mail (account-level, not tenant mail). */
  organizationId: string | null;
  /** Null for password-reset mail; set exactly for invite mail. */
  inviteId: string | null;
  kind: MailOutboxKind;
  recipientEmail: string;
  /** AES-256-GCM ciphertext of the action URL; null once wiped. */
  payloadCiphertext: string | null;
  status: MailOutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  lastErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  sentAt: Date | null;
}

/** Invite as API consumers see it. Never carries token or hash. */
export interface InviteDto {
  id: string;
  organizationId: string;
  email: string;
  role: InvitableRole;
  status: InviteStatus;
  invitedByUserId: string | null;
  grantThreadIds: string[];
  grantExpiresAt: string | null;
  /** Latest outbox state; `delivery` is the configured transport. */
  mailStatus: MailOutboxStatus | null;
  mailAttempts: number;
  delivery: 'sink' | 'smtp';
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberDto {
  userId: string;
  email: string | null;
  displayName: string | null;
  role: OrganizationRole;
  status: 'active' | 'locked';
  providers: string[];
  totpVerified: boolean;
  memberSince: string | null;
  /** True only for the signed-in caller (FE "(bạn)" marker). */
  isSelf: boolean;
}

/** Member list envelope: caller role + rows (FE contract). */
export interface MembersDto {
  members: MemberDto[];
  /** Role of the signed-in caller in this organization. */
  currentRole: OrganizationRole;
}

export interface InviteAuditRecord {
  tenantId: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  /** Metadata only: role/counts/status. Never email, never token. */
  metadata: Record<string, unknown> | null;
  at: string;
}

/** Stable invite error: Relay shape + details.identityCode. */
export class InviteError extends RelayApiError {
  constructor(
    status: HttpStatus,
    identityCode: string,
    message: string,
    extra?: Record<string, unknown>,
  ) {
    super(
      status === HttpStatus.NOT_FOUND
        ? 'NOT_FOUND'
        : status === HttpStatus.FORBIDDEN
          ? 'FORBIDDEN'
          : status === HttpStatus.UNAUTHORIZED
            ? 'UNAUTHORIZED'
            : status === HttpStatus.TOO_MANY_REQUESTS
              ? 'RATE_LIMITED'
              : status === HttpStatus.UNPROCESSABLE_ENTITY
                ? 'VALIDATION_ERROR'
                : 'DUPLICATE_REQUEST',
      status,
      message,
      { identityCode, ...extra },
    );
    this.message = message;
  }
}

export const inviteNotFound = (): InviteError =>
  new InviteError(HttpStatus.NOT_FOUND, 'invite_not_found', 'Not found');
export const inviteExpired = (): InviteError =>
  new InviteError(HttpStatus.GONE, 'invite_expired', 'Invite has expired');
export const inviteRevoked = (): InviteError =>
  new InviteError(HttpStatus.CONFLICT, 'invite_revoked', 'Invite was revoked');
export const inviteAccepted = (): InviteError =>
  new InviteError(
    HttpStatus.CONFLICT,
    'invite_already_accepted',
    'Invite was already accepted',
  );
export const inviteRoleForbidden = (): InviteError =>
  new InviteError(
    HttpStatus.FORBIDDEN,
    'invite_role_forbidden',
    'Your role may not invite or manage that role',
  );
export const inviteEmailMismatch = (): InviteError =>
  new InviteError(
    HttpStatus.FORBIDDEN,
    'invite_email_mismatch',
    'The signed-in email does not match the invited email',
  );

/** Throw the stable terminal-state error for a non-pending invite. */
export function assertInvitePending(invite: InviteRecord, now: Date): void {
  if (invite.status === 'accepted') throw inviteAccepted();
  if (invite.status === 'revoked') throw inviteRevoked();
  if (invite.status === 'expired' || invite.expiresAt.getTime() <= now.getTime()) {
    throw inviteExpired();
  }
}
