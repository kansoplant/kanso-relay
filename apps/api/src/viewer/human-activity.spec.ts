/**
 * UI parity Phase 1: GET /human/:mode/:threadId/activity.
 * Authority = conversation open; audit before projection;
 * human grant lifecycle only (own-only for grant-limited,
 * per-thread/per-org projection for Owner-default); strict
 * validation contract (422, defaults/clamps, no new 400).
 * Credential-kind negatives (dual 403, Bearer-only/no/invalid
 * session 401, locked/no-membership/TOTP/step-up gate) are
 * HumanSessionGuard behaviour, covered in
 * identity/human-session.spec.ts; here we pin that this
 * controller is behind that guard.
 */
import { HumanViewerController } from './human-viewer.controller';
import { HumanViewerService } from './human-viewer.service';
import { HumanSessionGuard } from '../identity/human-session.guard';
import type { HumanPrincipal } from '../identity/human-principal';
import type { OrganizationRole } from '../identity/identity.types';

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const THREAD = '11111111-1111-4111-8111-111111111111';
const d = (s: string) => new Date(s);

function principal(
  role: OrganizationRole, over: Partial<HumanPrincipal> = {},
): HumanPrincipal {
  return {
    kind: 'human', userId: 'user-1', email: 'a@example.test',
    displayName: 'A', organizationId: ORG, role, sessionId: 'sess-1', totpVerified: true,
    ...over,
  };
}

describe('human Activity endpoint (Phase 1)', () => {
  let threads: { findOne: jest.Mock; manager: { getRepository: jest.Mock } };
  let grants: { findOne: jest.Mock; find: jest.Mock };
  let audit: { record: jest.Mock };
  let activity: { project: jest.Mock };
  let service: HumanViewerService;
  const threadRow = {
    id: THREAD, tenantId: ORG, createdByAgentId: 'agent-1',
    createdAt: d('2026-12-20T00:00:00Z'),
  };
  const grantRows = [
    {
      id: 'hg-2', userId: 'user-2', grantedByUserId: 'owner-1',
      reason: 'secret reason', expiresAt: null,
      revokedAt: d('2026-12-20T03:00:00Z'),
      createdAt: d('2026-12-20T01:00:00Z'),
    },
    {
      id: 'hg-1', userId: 'user-1', grantedByUserId: 'owner-1',
      reason: null, expiresAt: d('2026-12-20T02:00:00Z'),
      revokedAt: null, createdAt: d('2026-12-20T00:30:00Z'),
    },
  ];

  beforeEach(() => {
    threads = {
      findOne: jest.fn().mockResolvedValue(threadRow),
      manager: { getRepository: jest.fn(() => ({
        count: jest.fn().mockResolvedValue(0),
        findOne: jest.fn().mockResolvedValue(null),
      })) },
    };
    grants = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue(grantRows),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    activity = {
      project: jest.fn(async (_t, _org, grantEvents, limit, offset) => ({
        data: grantEvents, total: grantEvents.length, limit, offset,
      })),
    };
    service = new HumanViewerService(
      threads as never, grants as never,
      { getGrantedThread: jest.fn() } as never,
      { readThread: jest.fn() } as never,
      { linkedThreadIds: jest.fn(), download: jest.fn() } as never,
      audit as never, activity as never);
  });

  it('controller sits behind HumanSessionGuard (credential negatives)', () => {
    const guards = Reflect.getMetadata(
      '__guards__', HumanViewerController) as unknown[];
    expect(guards).toContain(HumanSessionGuard);
  });

  it('owner-default: audit before projection, per-thread/per-org grants', async () => {
    const page = await service.getActivity(
      principal('owner'), 'monitor', THREAD, {});
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'human:user-1',
      action: 'human.thread.activity_read',
      targetType: 'thread', targetId: THREAD, tenantId: ORG,
      metadata: { mode: 'monitor', role: 'owner', access: 'owner-default' },
    }));
    expect(audit.record.mock.invocationCallOrder[0])
      .toBeLessThan(grants.find.mock.invocationCallOrder[0]);
    expect(audit.record.mock.invocationCallOrder[0])
      .toBeLessThan(activity.project.mock.invocationCallOrder[0]);
    expect(grants.find).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: ORG, threadId: THREAD },
      select: {
        id: true, expiresAt: true, revokedAt: true, createdAt: true,
      },
    }));
    expect(page.data.map((e) => e.eventType).sort()).toEqual([
      'grant.expired', 'grant.issued', 'grant.issued', 'grant.revoked',
    ]);
    // No user/token/session/reason fields leak in the projection.
    const json = JSON.stringify(page);
    for (const forbidden of [
      'user-1', 'user-2', 'owner-1', 'sess-1', 'secret reason',
      'userId', 'grantedBy', 'token', 'session', 'reason', 'content',
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(page.data.every((e) => e.actorId === 'system')).toBe(true);
  });

  it('grant-limited human sees only own grant lifecycle', async () => {
    grants.findOne.mockResolvedValue({ id: 'hg-1' });
    grants.find.mockResolvedValue([grantRows[1]]);
    const page = await service.getActivity(
      principal('monitor'), 'monitor', THREAD, {});
    expect(grants.find).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: ORG, threadId: THREAD, userId: 'user-1' },
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ access: 'grant' }),
    }));
    expect(page.total).toBe(2);
  });

  it('no grant / revoked / expired / cross-tenant: 404, no audit/projection', async () => {
    // findOne grant lookup already encodes revoked/expired as absent.
    await expect(service.getActivity(
      principal('participant'), 'monitor', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    threads.findOne.mockResolvedValue(null);
    await expect(service.getActivity(
      principal('owner', { organizationId: OTHER_ORG }),
      'monitor', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    expect(threads.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: THREAD, tenantId: OTHER_ORG },
    }));
    expect(audit.record).not.toHaveBeenCalled();
    expect(grants.find).not.toHaveBeenCalled();
    expect(activity.project).not.toHaveBeenCalled();
  });

  it('audit failure denies: no grant query, no projection, no DTO', async () => {
    audit.record.mockRejectedValue(new Error('audit down'));
    await expect(service.getActivity(
      principal('owner'), 'monitor', THREAD, {})).rejects.toThrow();
    expect(grants.find).not.toHaveBeenCalled();
    expect(activity.project).not.toHaveBeenCalled();
  });

  it('messages mode: monitor 403 messages_forbidden, others 404', async () => {
    await expect(service.getActivity(
      principal('monitor'), 'messages', THREAD, {}))
      .rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({
          error: expect.objectContaining({
            details: expect.objectContaining({ identityCode: 'messages_forbidden' }),
          }),
        }),
      });
    await expect(service.getActivity(
      principal('participant'), 'messages', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    expect(audit.record).not.toHaveBeenCalled();
    expect(activity.project).not.toHaveBeenCalled();
  });

  it('validation: bad mode/UUID/query shape/pagination are 422, never 400', async () => {
    const controller = new HumanViewerController(service);
    expect(() => controller.activity(
      principal('owner'), 'bogus', THREAD, {}))
      .toThrow(expect.objectContaining({ status: 422 }));
    expect(() => controller.activity(
      principal('owner'), 'monitor', 'not-a-uuid', {}))
      .toThrow(expect.objectContaining({ status: 422 }));
    for (const query of [
      { limit: ['1', '2'] }, { limit: { x: 1 } }, { offset: ['0'] },
      { limit: 'abc' }, { limit: '1.5' }, { limit: '-1' },
      { offset: '-2' }, { offset: 'x' }, { kind: 'dm' }, { q: 'hi' },
    ]) {
      await expect(service.getActivity(
        principal('owner'), 'monitor', THREAD, query as never))
        .rejects.toMatchObject({ status: 422 });
    }
    expect(activity.project).not.toHaveBeenCalled();
  });

  it('pagination defaults and clamps; boundary values pass after authz', async () => {
    const cases: Array<[Record<string, unknown>, number, number]> = [
      [{}, 50, 0], [{ limit: '', offset: '' }, 50, 0],
      [{ limit: '0' }, 1, 0], [{ limit: '500' }, 100, 0],
      [{ limit: '1', offset: '0' }, 1, 0],
      [{ limit: '100', offset: '3' }, 100, 3],
    ];
    for (const [query, limit, offset] of cases) {
      const page = await service.getActivity(
        principal('owner'), 'monitor', THREAD, query);
      expect([page.limit, page.offset]).toEqual([limit, offset]);
    }
    // Valid pagination does not widen authority.
    await expect(service.getActivity(
      principal('participant'), 'monitor', THREAD, { limit: '1' }))
      .rejects.toMatchObject({ status: 404 });
  });
});
