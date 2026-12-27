/**
 * New-conversation v0.1 authorization (simulated, no DB/HTTP):
 * POST /human/threads is Owner-only, enforced server-side from the
 * authenticated principal. Delegated admin / participant / monitor
 * are 403 even when the client smuggles role/tenant fields (the
 * global ValidationPipe rejects unknown DTO fields outright), and
 * an unauthenticated request is 401 at the guard before any
 * handler runs — in every denial nothing is created. Sending
 * inside an existing thread stays open to non-monitor members.
 */
import { ValidationPipe, type ExecutionContext } from '@nestjs/common';
import { ThreadKind } from '../database/entities/thread.entity';
import type { HumanPrincipal } from '../identity/human-principal';
import {
  HumanSessionGuard, type HumanRequest,
} from '../identity/human-session.guard';
import type { OrganizationRole } from '../identity/identity.types';
import { CreateHumanThreadDto } from '../messaging/dto/human-chat.dto';
import { HumanChatController } from './human-chat.controller';
import { HumanChatService } from './human-chat.service';

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';

function principal(role: OrganizationRole): HumanPrincipal {
  return {
    kind: 'human',
    userId: `user-${role}`,
    email: `${role}@example.test`,
    displayName: role,
    organizationId: ORG,
    role,
    sessionId: 'sess-sim',
    totpVerified: true,
  };
}

function build() {
  const messaging = {
    createHumanThread: jest.fn(async () => ({ id: 'thread-1' })),
    sendHumanMessageInput: jest.fn(async () => ({ duplicate: false })),
  };
  const rateLimiter = { consume: jest.fn(() => true) };
  const service = new HumanChatService(
    messaging as never,
    {} as never,
    { record: jest.fn(async () => undefined) } as never,
    rateLimiter as never,
  );
  return { messaging, rateLimiter, service };
}

const DM = { kind: ThreadKind.Direct, memberAgentHandles: ['muse-hanah'] };

describe('human thread creation is Owner-only (v0.1)', () => {
  it('Owner creates a DM; only whitelisted DTO fields are forwarded', async () => {
    const { messaging, service } = build();
    const owner = principal('owner');
    const dto = {
      ...DM,
      // Smuggled fields must never reach the messaging core; the
      // pipe rejects them in HTTP (below), the service ignores them.
      role: 'participant', tenantId: OTHER_ORG, organizationId: OTHER_ORG,
    } as never;
    await expect(service.createThread(owner, dto))
      .resolves.toEqual({ id: 'thread-1' });
    expect(messaging.createHumanThread).toHaveBeenCalledTimes(1);
    expect(messaging.createHumanThread).toHaveBeenCalledWith(owner, {
      kind: ThreadKind.Direct,
      memberAgentHandles: ['muse-hanah'],
      memberUserIds: undefined,
    });
  });

  it.each(['admin', 'participant', 'monitor'] as const)(
    '%s is 403 thread_create_forbidden, even with forged role/tenant',
    async (role) => {
      const { messaging, rateLimiter, service } = build();
      const dto = {
        ...DM, role: 'owner', tenantId: ORG, organizationId: ORG,
      } as never;
      const error = await Promise.resolve()
        .then(() => service.createThread(principal(role), dto))
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 403 });
      expect(JSON.stringify(
        (error as { getResponse: () => unknown }).getResponse(),
      )).toContain('thread_create_forbidden');
      expect(messaging.createHumanThread).not.toHaveBeenCalled();
      expect(rateLimiter.consume).not.toHaveBeenCalled();
    },
  );

  it('participant still sends inside an existing thread', async () => {
    const { messaging, service } = build();
    const member = principal('participant');
    const input = { text: 'hi', idempotencyKey: 'key-1' } as never;
    await expect(service.sendMessage(member, 'thread-1', input))
      .resolves.toEqual({ duplicate: false });
    expect(messaging.sendHumanMessageInput)
      .toHaveBeenCalledWith(member, 'thread-1', input);
  });

  it('global ValidationPipe rejects forged role/tenant DTO fields', async () => {
    // Same options as main.ts bootstrap.
    const pipe = new ValidationPipe({
      forbidNonWhitelisted: true, transform: true, whitelist: true,
    });
    const meta = {
      type: 'body' as const, metatype: CreateHumanThreadDto, data: undefined,
    };
    await expect(pipe.transform({ ...DM }, meta))
      .resolves.toMatchObject(DM);
    for (const forged of [
      { ...DM, role: 'owner' },
      { ...DM, tenantId: ORG },
      { ...DM, organizationId: ORG },
      { ...DM, userId: 'user-owner' },
    ]) {
      await expect(pipe.transform(forged, meta))
        .rejects.toMatchObject({ status: 400 });
    }
  });

  it('unauthenticated POST /human/threads is 401; handler never runs', async () => {
    const { messaging, service } = build();
    const controller = new HumanChatController(service);
    const identity = {
      resolvePrincipal: jest.fn(),
      touchActivity: jest.fn(),
    };
    const guard = new HumanSessionGuard(identity as never, {
      enabled: true, trustedOrigins: ['https://relay.example.test'],
    } as never);
    // Mimic Nest dispatch: guard first, handler only on success.
    const dispatch = async (req: Partial<HumanRequest>) => {
      const ctx = {
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
      await guard.canActivate(ctx);
      return controller.createThread(req.humanPrincipal!, DM as never);
    };
    await expect(dispatch({
      method: 'POST', headers: {}, identitySession: null,
    } as Partial<HumanRequest>)).rejects.toMatchObject({ status: 401 });
    await expect(dispatch({
      method: 'POST',
      headers: { authorization: 'Bearer kv_simulated' },
      identitySession: null,
    } as Partial<HumanRequest>)).rejects.toMatchObject({ status: 401 });
    expect(identity.resolvePrincipal).not.toHaveBeenCalled();
    expect(messaging.createHumanThread).not.toHaveBeenCalled();
  });
});
