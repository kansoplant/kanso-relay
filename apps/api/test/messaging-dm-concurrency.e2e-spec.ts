/**
 * DM thread concurrency (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.3)
 * — real AppModule, real `MessagingService`, real PostgreSQL on the
 * scratch database (see `test-db.ts`; NEVER `kanso_relay_dev`).
 *
 * Finding 4.3: `createThread` checked for an existing DM with
 * `findDmThread` OUTSIDE the insert transaction, and no DB constraint
 * stopped two concurrent creates for the same pair from both
 * inserting — duplicate DM threads for one pair.
 *
 * The race is exercised at the service layer on purpose: a probe run
 * showed the HTTP stack in this harness serialises concurrent
 * `POST /threads` (10 concurrent HTTP creates yielded 1 thread even
 * on unfixed code, first request ~2 s), while 10 concurrent
 * service-level `createThread` calls yielded 8 distinct threads on
 * unfixed code. The bug lives in the service + the missing DB
 * invariant, so the service call is the faithful repro surface.
 *
 * Run: `TEST_DATABASE_NAME=kanso_relay_test_cr_dm pnpm --filter
 * @kanso-relay/api test:e2e -- messaging-dm-concurrency --runInBand`
 * (suites sharing one scratch DB must not run in parallel).
 * Requires a reachable PostgreSQL. All data is simulated.
 */
// Test-environment isolation MUST be imported first: it deletes a
// leaked DATABASE_URL from the shell and points DATABASE_* at the
// scratch DB (see test-env.ts). No other import may precede it.
import './test-env';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Agent } from '../src/database/entities/agent.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
import { ThreadMember } from '../src/database/entities/thread-member.entity';
import { AppModule } from '../src/app.module';
import { MessagingService } from '../src/messaging/messaging.service';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

describe('DM thread concurrency (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let service: MessagingService;

  let hanahId: string;
  let ethanId: string;

  /** Insert an agent directly (bootstrap, before any service call). */
  async function seedAgent(handle: string): Promise<string> {
    const agentRepo = seedDs.getRepository(Agent);
    const agent = await agentRepo.save(agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle }));
    return agent.id;
  }

  /** How many kind='dm' threads exist for exactly this pair of agents. */
  async function countDmThreadsForPair(
    agentAId: string,
    agentBId: string,
  ): Promise<number> {
    const want = [agentAId, agentBId].sort();
    const dmThreads = await seedDs
      .getRepository(Thread)
      .find({ where: { kind: ThreadKind.Direct } });
    const memberRepo = seedDs.getRepository(ThreadMember);
    let count = 0;
    for (const t of dmThreads) {
      const members = await memberRepo.find({ where: { threadId: t.id } });
      const ids = members.map((m) => m.agentId).sort();
      if (ids.length === 2 && ids[0] === want[0] && ids[1] === want[1]) {
        count += 1;
      }
    }
    return count;
  }

  beforeAll(async () => {
    seedDs = await resetTestDb();
    hanahId = await seedAgent('muse-hanah');
    ethanId = await seedAgent('muse-ethan');

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    service = app.get(MessagingService);
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  // Explicit timeout: the race takes ~4 s under load against a 5 s
  // default Jest timeout (flaked once during verification).
  it('concurrent DM creates for the same pair return ONE thread', async () => {
    // Warm the app connection pool first: on a cold pool the first
    // concurrent batch can serialise while connections are
    // established, which hides the race. (10 = the pg default max.)
    const appDs = app.get(DataSource);
    await Promise.all(
      Array.from({ length: 10 }, () => appDs.query('SELECT 1')),
    );
    // Race several fresh pairs in rounds: whether one batch overlaps
    // enough to collide is scheduling-dependent (this VM is shared
    // and heavily loaded), so give the race several independent
    // chances. Before the fix at least one round yields duplicates;
    // after the fix every round must yield exactly one thread.
    for (let round = 0; round < 5; round++) {
      const aHandle = `muse-race-a-${round}`;
      const bHandle = `muse-race-b-${round}`;
      const aId = await seedAgent(aHandle);
      const bId = await seedAgent(bHandle);
      // N=10 concurrent creates, half with the pair reversed (B,A):
      // without a DB invariant several calls insert their own thread.
      // No call may throw (a 23505 must not surface to the caller).
      const results = await Promise.all([
        ...Array.from({ length: 5 }, () =>
          service.createThread(aId, ThreadKind.Direct, [bHandle]),
        ),
        ...Array.from({ length: 5 }, () =>
          service.createThread(bId, ThreadKind.Direct, [aHandle]),
        ),
      ]);
      // All concurrent calls return the SAME thread id.
      const ids = new Set(results.map((r) => r.id));
      expect(ids.size).toBe(1);
      expect(results[0].kind).toBe('dm');
      // Exactly one DM thread exists for the pair in the database.
      expect(await countDmThreadsForPair(aId, bId)).toBe(1);
      // The winning row carries the canonical (sorted) DM pair.
      const winnerId = [...ids][0];
      const rows = await seedDs.query(
        `SELECT "dm_agent_a_id", "dm_agent_b_id" FROM "threads" WHERE "id" = $1`,
        [winnerId],
      );
      const want = [aId, bId].sort();
      expect(rows).toHaveLength(1);
      expect(rows[0].dm_agent_a_id).toBe(want[0]);
      expect(rows[0].dm_agent_b_id).toBe(want[1]);
    }
  }, 30_000);

  it('sequential DM create for the same pair returns the existing thread', async () => {
    const first = await service.createThread(hanahId, ThreadKind.Direct, [
      'muse-ethan',
    ]);
    const second = await service.createThread(hanahId, ThreadKind.Direct, [
      'muse-ethan',
    ]);
    expect(second.id).toBe(first.id);
    expect(await countDmThreadsForPair(hanahId, ethanId)).toBe(1);
  });
});
