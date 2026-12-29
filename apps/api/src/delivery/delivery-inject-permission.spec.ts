import { MessageStatus } from '../database/entities/message.entity';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { DeliveryEvidenceState } from '../database/entities/delivery-attempt.entity';
import { DeliveryNodeStatus } from '../database/entities/delivery-node.entity';
import {
  DeliveryRegistrationStatus,
  DeliveryRouteMode,
} from '../database/entities/delivery-registration.entity';
import {
  InjectPermissionInput,
  evaluateInjectPermission,
} from './delivery-inject-permission';

// Historical grant vs live inject permission (Codex S1 review):
// replay/lookup must re-check lease/revoke/epoch/generation and
// never present an old grant as standing permission to inject.
describe('evaluateInjectPermission', () => {
  const now = new Date('2026-12-29T05:00:00.000Z');
  const leasedUntil = new Date('2026-12-29T05:04:00.000Z');

  function live(): InjectPermissionInput {
    return {
      now,
      entry: {
        status: QueueEntryStatus.Claimed,
        batchId: 'lease-1',
        leasedUntil,
        tenantId: 'tenant-1',
      },
      attempt: {
        evidenceState: DeliveryEvidenceState.Admitted,
        closedAt: null,
        leaseId: 'lease-1',
        nodeId: 'node-1',
        registrationId: 'reg-1',
        recipientAgentId: 'agent-1',
        tenantId: 'tenant-1',
        routeEpoch: '3',
        sessionGeneration: '2',
        capabilityVersion: 1,
      },
      node: { id: 'node-1', tenantId: 'tenant-1', status: DeliveryNodeStatus.Active },
      registration: {
        id: 'reg-1',
        nodeId: 'node-1',
        recipientAgentId: 'agent-1',
        tenantId: 'tenant-1',
        status: DeliveryRegistrationStatus.Active,
        sessionGeneration: '2',
      },
      route: {
        routeMode: DeliveryRouteMode.AdmissionRequired,
        registrationId: 'reg-1',
        routeEpoch: '3',
        tenantId: 'tenant-1',
      },
      message: { status: MessageStatus.Queued, expiresAt: null },
      heldOrQuarantined: false,
    };
  }

  it('allows only inside the live lease bound', () => {
    const permission = evaluateInjectPermission(live());
    expect(permission.allowed).toBe(true);
    expect(permission.denialCode).toBeNull();
    expect(permission.validUntil).toBe(leasedUntil.toISOString());
    expect(permission.checkedAt).toBe(now.toISOString());
  });

  it('bounds validUntil by message expiry when sooner than lease', () => {
    const input = live();
    const expiresAt = new Date(now.getTime() + 60_000);
    if (input.message) input.message.expiresAt = expiresAt;
    expect(evaluateInjectPermission(input).validUntil).toBe(
      expiresAt.toISOString(),
    );
  });

  it.each([
    [
      'lease expired after grant (response lost)',
      (i: InjectPermissionInput) => {
        i.entry.leasedUntil = new Date(now.getTime() - 1);
      },
      'lease_expired',
    ],
    [
      'node revoked after grant',
      (i: InjectPermissionInput) => {
        if (i.node) i.node.status = DeliveryNodeStatus.Revoked;
      },
      'registration_revoked',
    ],
    [
      'registration revoked after grant',
      (i: InjectPermissionInput) => {
        if (i.registration) {
          i.registration.status = DeliveryRegistrationStatus.Revoked;
        }
      },
      'registration_revoked',
    ],
    [
      'registration superseded after grant',
      (i: InjectPermissionInput) => {
        if (i.registration) {
          i.registration.status = DeliveryRegistrationStatus.Superseded;
        }
      },
      'registration_revoked',
    ],
    [
      'route epoch moved on',
      (i: InjectPermissionInput) => {
        if (i.route) i.route.routeEpoch = '4';
      },
      'stale_epoch',
    ],
    [
      'route cut back to legacy',
      (i: InjectPermissionInput) => {
        if (i.route) i.route.routeMode = DeliveryRouteMode.Legacy;
      },
      'admission_conflict',
    ],
    [
      'session generation superseded',
      (i: InjectPermissionInput) => {
        if (i.registration) i.registration.sessionGeneration = '3';
      },
      'stale_generation',
    ],
    [
      'attempt in in_doubt hold',
      (i: InjectPermissionInput) => {
        i.attempt.evidenceState = DeliveryEvidenceState.InDoubt;
      },
      'in_doubt_hold',
    ],
    [
      'attempt already accepted (settled history)',
      (i: InjectPermissionInput) => {
        i.attempt.evidenceState = DeliveryEvidenceState.AcceptedToSession;
        i.attempt.closedAt = now;
      },
      'admission_conflict',
    ],
    [
      'delivery acked',
      (i: InjectPermissionInput) => {
        i.entry.status = QueueEntryStatus.Acked;
      },
      'terminal_delivery',
    ],
    [
      'capability version no longer current',
      (i: InjectPermissionInput) => {
        i.attempt.capabilityVersion = 99;
      },
      'capability_mismatch',
    ],
    [
      'message held/quarantined after grant',
      (i: InjectPermissionInput) => {
        i.heldOrQuarantined = true;
      },
      'admission_conflict',
    ],
  ])('denies inject when %s', (_label, mutate, denialCode) => {
    const input = live();
    mutate(input);
    const permission = evaluateInjectPermission(input);
    expect(permission.allowed).toBe(false);
    expect(permission.denialCode).toBe(denialCode);
    expect(permission.validUntil).toBeNull();
  });
});
