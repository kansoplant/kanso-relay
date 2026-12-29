import { randomUUID } from 'node:crypto';
import { DeliveryAdmissionEvidence20261229110000 } from '../database/migrations/20261229110000-DeliveryAdmissionEvidence';
import {
  evidencePayloadHash,
  expectedPayloadDigest,
  validateAdmissionRequest,
  validateEvidenceRequest,
} from './delivery.types';

const DIGEST = 'a'.repeat(64);

function admissionBody() {
  return {
    commandId: randomUUID(),
    registrationId: randomUUID(),
    sessionGeneration: 1,
    routeEpoch: 1,
    leaseId: randomUUID(),
    payloadDigest: DIGEST,
    capabilityVersion: 1,
  };
}

function evidenceBody() {
  return {
    evidenceId: 'ev-1',
    kind: 'accepted_to_session',
    admissionId: randomUUID(),
    commandId: randomUUID(),
    registrationId: randomUUID(),
    sessionGeneration: 1,
    routeEpoch: 1,
    providerKind: 'codex',
    providerSessionRef: 'sess-1',
    providerThreadRef: 'thread-1',
    accountHomeIdentity: 'home-1',
    payloadDigest: DIGEST,
    outcomeDetailCode: 'rollout_exact_match',
    sideEffect: 'accepted',
  };
}

describe('S1 delivery contract validation', () => {
  it('accepts a well-formed admission request', () => {
    expect(validateAdmissionRequest(admissionBody()).capabilityVersion).toBe(1);
  });

  it('rejects non-uuid command and malformed digest', () => {
    expect(() =>
      validateAdmissionRequest({ ...admissionBody(), commandId: 'x' }),
    ).toThrow();
    expect(() =>
      validateAdmissionRequest({ ...admissionBody(), payloadDigest: 'zz' }),
    ).toThrow();
  });

  it('rejects unknown evidence kind and side-effect class', () => {
    expect(() =>
      validateEvidenceRequest({ ...evidenceBody(), kind: 'delivered' }),
    ).toThrow();
    expect(() =>
      validateEvidenceRequest({ ...evidenceBody(), sideEffect: 'maybe' }),
    ).toThrow();
  });

  it('evidence payload hash is stable and payload-sensitive', () => {
    const a = validateEvidenceRequest(evidenceBody());
    const b = validateEvidenceRequest({
      ...evidenceBody(),
      admissionId: a.admissionId,
      commandId: a.commandId,
      registrationId: a.registrationId,
    });
    expect(evidencePayloadHash(a)).toBe(evidencePayloadHash(b));
    const c = { ...b, outcomeDetailCode: 'other_code' };
    expect(evidencePayloadHash(c)).not.toBe(evidencePayloadHash(a));
  });

  it('payload digest binds message, delivery, attempt and content version', () => {
    const base = {
      messageId: randomUUID(),
      deliveryId: randomUUID(),
      attemptId: randomUUID(),
      recipientAgentId: randomUUID(),
      contentCiphertext: Buffer.from('ciphertext-v1'),
    };
    const digest = expectedPayloadDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(
      expectedPayloadDigest({ ...base, contentCiphertext: Buffer.from('v2') }),
    ).not.toBe(digest);
    expect(
      expectedPayloadDigest({ ...base, attemptId: randomUUID() }),
    ).not.toBe(digest);
  });
});

describe('S1 migration is expand-only', () => {
  it('creates new tables and never drops/renames existing schema in up', async () => {
    const sql: string[] = [];
    const runner = {
      query: jest.fn(async (q: string) => {
        sql.push(q);
      }),
    };
    await new DeliveryAdmissionEvidence20261229110000().up(runner as never);
    const joined = sql.join('\n');
    for (const table of [
      'delivery_nodes',
      'delivery_registrations',
      'delivery_route_ownership',
      'delivery_attempts',
      'delivery_evidence_events',
    ]) {
      expect(joined).toContain(`CREATE TABLE "${table}"`);
    }
    expect(joined).not.toMatch(/DROP TABLE|DROP COLUMN|RENAME/);
    // One open admitted/in_doubt attempt per delivery at data level.
    expect(joined).toContain('UQ_delivery_attempts_one_admitted');
    expect(joined).toContain('UQ_delivery_evidence_attempt_evidence');
    // No backfill of legacy evidence.
    expect(joined).not.toMatch(/INSERT INTO "delivery_attempts"/);
  });

  it('down refuses when S1 data exists', async () => {
    const runner = {
      query: jest.fn(async (q: string) => {
        if (q.includes('RAISE EXCEPTION')) {
          throw new Error('down refused');
        }
      }),
    };
    await expect(
      new DeliveryAdmissionEvidence20261229110000().down(runner as never),
    ).rejects.toThrow('down refused');
  });
});
