import { DataSource, EntityManager } from 'typeorm';
import { isUuid } from '../common/validation';
import { NotFoundError, ValidationError } from '../common/errors';
import { Agent } from '../database/entities/agent.entity';
import {
  DeliveryNode,
  DeliveryNodeStatus,
} from '../database/entities/delivery-node.entity';
import {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
} from '../database/entities/delivery-registration.entity';
import { IAuditLogger } from '../ports/policy-audit.port';
import { holdAdmittedAttempts } from './delivery-attempts';
import {
  DeliveryError,
  assertCode,
  assertOpaqueRef,
  sha256Hex,
} from './delivery.types';
import type { OperatorActor } from './delivery-operator.service';

/**
 * Registration creation with launchId idempotency (ADR-0048,
 * local-node runtime plan v0.5 §3). The daemon mints a local
 * `launchId` (UUID) per launch and presents it on
 * POST /delivery-registrations; Relay stays the authority that
 * mints session/registration generations. Durable uniqueness is
 * scoped (tenant, node, recipient, launchId): an identical replay
 * (crash-after-commit / lost response) returns the original
 * receipt instead of minting a second registration, and a replay
 * with a changed payload is `409 registration_conflict`. Requests
 * without a launchId keep the legacy behaviour exactly (fresh row
 * per request, launchId null in the receipt).
 */

export interface RegistrationCreateRequest {
  nodeId: string;
  recipientAgentId: string;
  providerKind: string;
  providerSessionRef: string;
  providerThreadRef: string | null;
  accountHomeIdentity: string;
  launchId: string | null;
  /** Canonical hash of the payload fields a replay must match. */
  requestHash: string;
}

export function parseRegistrationCreate(
  body: Record<string, unknown>,
): RegistrationCreateRequest {
  const launchId =
    body.launchId == null ? null : parseLaunchId(body.launchId);
  const providerKind = assertCode(body.providerKind, 'providerKind');
  const providerSessionRef = assertOpaqueRef(
    body.providerSessionRef,
    'providerSessionRef',
  );
  const providerThreadRef =
    body.providerThreadRef == null
      ? null
      : assertOpaqueRef(body.providerThreadRef, 'providerThreadRef');
  const accountHomeIdentity = assertOpaqueRef(
    body.accountHomeIdentity,
    'accountHomeIdentity',
  );
  return {
    nodeId: String(body.nodeId ?? ''),
    recipientAgentId: String(body.recipientAgentId ?? ''),
    providerKind,
    providerSessionRef,
    providerThreadRef,
    accountHomeIdentity,
    launchId,
    requestHash: registrationRequestHash({
      providerKind,
      providerSessionRef,
      providerThreadRef,
      accountHomeIdentity,
    }),
  };
}

function parseLaunchId(value: unknown): string {
  if (!isUuid(value)) {
    throw new ValidationError('Invalid launchId: must be a UUID', {
      field: 'launchId',
    });
  }
  // UUID column reads back lowercase; normalise so the receipt and
  // the stored scope agree byte-for-byte.
  return value.toLowerCase();
}

/**
 * Canonical payload hash persisted beside the launchId. Tenant,
 * node and recipient are the uniqueness scope columns, so they are
 * deliberately not in the hash: the same launchId under a
 * different scope is a different registration, while any change to
 * provider/session/thread/home under the same scope conflicts.
 * Only hashes of the opaque refs enter the digest.
 */
export function registrationRequestHash(input: {
  providerKind: string;
  providerSessionRef: string;
  providerThreadRef: string | null;
  accountHomeIdentity: string;
}): string {
  return sha256Hex(
    JSON.stringify([
      'kanso-registration-request-v1',
      input.providerKind,
      sha256Hex(input.providerSessionRef),
      input.providerThreadRef ? sha256Hex(input.providerThreadRef) : null,
      sha256Hex(input.accountHomeIdentity),
    ]),
  );
}

/**
 * Receipt returned for both a fresh create and an identical
 * replay: same registrationId and server generations. `status`
 * is the registration's current status, so replaying a launch
 * that has since been superseded/revoked reports that instead of
 * resurrecting it; a replay never supersedes, holds attempts or
 * mints generations.
 */
export function registrationReceipt(
  registration: DeliveryRegistration,
  idempotentReplay: boolean,
) {
  return {
    registrationId: registration.id,
    nodeId: registration.nodeId,
    recipientAgentId: registration.recipientAgentId,
    providerKind: registration.providerKind,
    sessionGeneration: Number(registration.sessionGeneration),
    registrationGeneration: Number(registration.registrationGeneration),
    accountHomeIdentityHash: registration.accountHomeIdentityHash,
    providerThreadRefHash: registration.providerThreadRefHash,
    status: registration.status,
    launchId: registration.launchId,
    idempotentReplay,
  };
}

export async function createRegistration(
  dataSource: DataSource,
  audit: IAuditLogger,
  actor: OperatorActor,
  body: Record<string, unknown>,
) {
  const req = parseRegistrationCreate(body);
  try {
    return await dataSource.transaction((manager) =>
      createInTransaction(manager, audit, actor, req),
    );
  } catch (err) {
    // Backstop for a race the advisory lock cannot see (e.g. a
    // writer outside this path): the partial unique index settles
    // concurrent identical requests to one row, and the loser
    // re-reads the committed row and replays/conflicts against it
    // instead of surfacing a raw unique violation.
    if (req.launchId && isLaunchUniqueViolation(err)) {
      const existing = await dataSource
        .getRepository(DeliveryRegistration)
        .findOne({ where: launchScope(actor, req) });
      if (existing) return settleReplay(audit, actor, req, existing);
    }
    throw err;
  }
}

function launchScope(actor: OperatorActor, req: RegistrationCreateRequest) {
  return {
    tenantId: actor.tenantId,
    nodeId: req.nodeId,
    recipientAgentId: req.recipientAgentId,
    launchId: req.launchId as string,
  };
}

async function createInTransaction(
  manager: EntityManager,
  audit: IAuditLogger,
  actor: OperatorActor,
  req: RegistrationCreateRequest,
) {
  // Serialise registration creation per (tenant, node, recipient)
  // for the transaction's life: concurrent identical requests
  // settle to one row/one receipt, and generation minting plus
  // supersede can never interleave for the same scope. The
  // partial unique index is the durable backstop.
  await manager.query(
    `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
    [
      `kanso-registration-v1|${actor.tenantId}|${req.nodeId}|` +
        req.recipientAgentId,
    ],
  );
  const repo = manager.getRepository(DeliveryRegistration);
  if (req.launchId) {
    const existing = await repo.findOne({ where: launchScope(actor, req) });
    if (existing) return settleReplay(audit, actor, req, existing);
  }
  const node = await manager
    .getRepository(DeliveryNode)
    .findOne({ where: { id: req.nodeId } });
  const recipient = await manager
    .getRepository(Agent)
    .findOne({ where: { id: req.recipientAgentId } });
  if (
    !node ||
    node.tenantId !== actor.tenantId ||
    node.status !== DeliveryNodeStatus.Active ||
    !recipient ||
    recipient.tenantId !== actor.tenantId
  ) {
    throw new NotFoundError('Node or recipient not found');
  }
  const previous = await repo.findOne({
    where: {
      nodeId: req.nodeId,
      recipientAgentId: req.recipientAgentId,
      providerKind: req.providerKind,
      status: DeliveryRegistrationStatus.Active,
    },
  });
  const rows: { next_gen: string }[] = await manager.query(
    `SELECT COALESCE(MAX(session_generation), 0) + 1 AS next_gen
       FROM delivery_registrations
      WHERE node_id = $1 AND recipient_agent_id = $2
        AND provider_kind = $3`,
    [req.nodeId, req.recipientAgentId, req.providerKind],
  );
  if (previous) {
    previous.status = DeliveryRegistrationStatus.Superseded;
    await repo.save(previous);
    await holdAdmittedAttempts(manager, previous.id, 'registration_superseded');
  }
  const registration = await repo.save(
    repo.create({
      tenantId: actor.tenantId,
      nodeId: req.nodeId,
      recipientAgentId: req.recipientAgentId,
      providerKind: req.providerKind,
      providerSessionRefHash: sha256Hex(req.providerSessionRef),
      providerThreadRefHash: req.providerThreadRef
        ? sha256Hex(req.providerThreadRef)
        : null,
      accountHomeIdentityHash: sha256Hex(req.accountHomeIdentity),
      sessionGeneration: String(rows[0].next_gen),
      registrationGeneration: String(rows[0].next_gen),
      journalId: null,
      journalLastSeq: null,
      journalLastHash: null,
      journalAnchorUpdatedAt: null,
      status: DeliveryRegistrationStatus.Active,
      revokedAt: null,
      launchId: req.launchId,
      registrationRequestHash: req.launchId ? req.requestHash : null,
    }),
  );
  await audit.log({
    tenantId: actor.tenantId,
    actor: actor.handle,
    actorAgentId: actor.agentId,
    action: 'delivery.registration_create',
    targetType: 'delivery_registration',
    targetId: registration.id,
    metadata: {
      nodeId: req.nodeId,
      recipientAgentId: req.recipientAgentId,
      providerKind: req.providerKind,
      sessionGeneration: Number(registration.sessionGeneration),
      launchId: req.launchId,
      idempotentReplay: false,
    },
  });
  return registrationReceipt(registration, false);
}

/** Identical replay returns the original receipt; changed payload conflicts. */
async function settleReplay(
  audit: IAuditLogger,
  actor: OperatorActor,
  req: RegistrationCreateRequest,
  existing: DeliveryRegistration,
) {
  const identical = existing.registrationRequestHash === req.requestHash;
  await audit.log({
    tenantId: actor.tenantId,
    actor: actor.handle,
    actorAgentId: actor.agentId,
    action: identical
      ? 'delivery.registration_replay'
      : 'delivery.registration_conflict',
    targetType: 'delivery_registration',
    targetId: existing.id,
    metadata: {
      nodeId: req.nodeId,
      recipientAgentId: req.recipientAgentId,
      providerKind: existing.providerKind,
      sessionGeneration: Number(existing.sessionGeneration),
      launchId: req.launchId,
      idempotentReplay: identical,
    },
  });
  if (!identical) {
    throw new DeliveryError(
      'registration_conflict',
      'launchId already registered with a different payload in this ' +
        'tenant/node/recipient scope',
      { launchId: req.launchId, registrationId: existing.id },
    );
  }
  return registrationReceipt(existing, true);
}

function isLaunchUniqueViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    constraint?: string;
    driverError?: { code?: string; constraint?: string };
  };
  const code = e?.code ?? e?.driverError?.code;
  const constraint = e?.constraint ?? e?.driverError?.constraint;
  return (
    code === '23505' &&
    (constraint === undefined ||
      constraint === 'UQ_delivery_registrations_launch_scope')
  );
}
