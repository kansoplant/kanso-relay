import { getMetadataArgsStorage } from 'typeorm';
import { DeliveryRegistration } from './entities/delivery-registration.entity';
import { RegistrationLaunchIdempotency20270101120000 } from './migrations/20270101120000-RegistrationLaunchIdempotency';

// PR #133 finding 12: the paired launch_id /
// registration_request_hash CHECK must reject launch_id NOT NULL
// with a NULL hash. PostgreSQL CHECK accepts UNKNOWN and
// NULL ~ regex is NULL, so the nonnull-launch branch has to state
// registration_request_hash IS NOT NULL explicitly — in the
// migration and in the entity metadata alike, or the two drift.
// The real-database behaviour (both asymmetric NULLs, bad hashes)
// is covered by delivery-registration-idempotency.e2e-spec.ts.
describe('registration launch CHECK (migration + entity)', () => {
  const normalise = (sql: string) => sql.replace(/\s+/g, ' ').trim();

  it('migration CHECK states hash IS NOT NULL in the nonnull-launch branch', async () => {
    const statements: string[] = [];
    const runner = {
      query: async (sql: string) => {
        statements.push(sql);
      },
    };
    await new RegistrationLaunchIdempotency20270101120000().up(
      runner as never,
    );
    const check = statements.find((sql) =>
      sql.includes('CHK_delivery_registrations_launch'),
    );
    expect(check).toBeDefined();
    expect(normalise(check as string)).toContain(
      '("launch_id" IS NULL AND "registration_request_hash" IS NULL) ' +
        'OR ("launch_id" IS NOT NULL ' +
        'AND "registration_request_hash" IS NOT NULL ' +
        `AND "registration_request_hash" ~ '^[0-9a-f]{64}$')`,
    );
  });

  it('entity CHECK matches the migration CHECK', () => {
    const checks = getMetadataArgsStorage().checks.filter(
      (check) => check.target === DeliveryRegistration,
    );
    const launchCheck = checks
      .map((check) => normalise(String(check.expression)))
      .find((expression) => expression.includes('launch_id'));
    expect(launchCheck).toBe(
      '("launch_id" IS NULL AND "registration_request_hash" IS NULL) ' +
        'OR ("launch_id" IS NOT NULL ' +
        'AND "registration_request_hash" IS NOT NULL ' +
        `AND "registration_request_hash" ~ '^[0-9a-f]{64}$')`,
    );
  });
});
