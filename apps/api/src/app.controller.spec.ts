import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AdminGuard } from './auth/admin.guard';
import { BearerAuthGuard } from './auth/bearer-auth.guard';
import { QueueService } from './queue/queue.service';

// Unit test for the health endpoints (rest.md §5.1). Intentionally does
// NOT import AppModule, so it runs without DatabaseModule: DataSource
// and QueueService are mocked here.
//
// CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(c): the public
// `GET /health` must NOT leak queue depth — `queueDepth` /
// `deadLetterCount` live behind admin auth on `GET /admin/health`.
describe('AppController', () => {
  let appController: AppController;
  let dataSource: { query: jest.Mock };
  let queue: { queueDepth: jest.Mock };

  beforeEach(async () => {
    dataSource = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) };
    queue = {
      queueDepth: jest.fn().mockResolvedValue({
        totalPending: 2,
        totalClaimed: 1,
        totalDeadLetter: 1,
        byAgent: [],
      }),
    };
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [
        AppService,
        { provide: DataSource, useValue: dataSource },
        { provide: QueueService, useValue: queue },
      ],
    })
      // Guards are only exercised at the HTTP layer (e2e); here they
      // are stubbed so the controller can be built in isolation.
      .overrideGuard(BearerAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(AdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    appController = app.get<AppController>(AppController);
  });

  describe('GET /health', () => {
    it('should return the minimal public health shape (no queue fields)', async () => {
      const health = await appController.getHealth();
      expect(health).toMatchObject({
        status: 'ok',
        version: '0.1.0',
        database: 'ok',
      });
      expect(health).not.toHaveProperty('queueDepth');
      expect(health).not.toHaveProperty('deadLetterCount');
      expect(health.uptimeSeconds).toEqual(expect.any(Number));
      expect(health.timestamp).toEqual(expect.any(String));
    });

    it('should report degraded (still 200-shaped) when the DB is down', async () => {
      dataSource.query.mockRejectedValueOnce(new Error('connection refused'));
      const health = await appController.getHealth();
      expect(health.status).toBe('degraded');
      expect(health.database).toBe('error');
      expect(health).not.toHaveProperty('queueDepth');
    });

    it('should not touch the queue service', async () => {
      queue.queueDepth.mockRejectedValueOnce(new Error('relation does not exist'));
      const health = await appController.getHealth();
      expect(health.status).toBe('ok');
      expect(health.database).toBe('ok');
      expect(queue.queueDepth).not.toHaveBeenCalled();
    });
  });

  describe('GET /admin/health', () => {
    it('should return the full health shape including queue depth', async () => {
      const health = await appController.getAdminHealth({ tenantId: 'tenant-a' } as never);
      expect(queue.queueDepth).toHaveBeenCalledWith('tenant-a');
      expect(health).toMatchObject({
        status: 'ok',
        version: '0.1.0',
        database: 'ok',
        queueDepth: 3,
        deadLetterCount: 1,
      });
      expect(health.uptimeSeconds).toEqual(expect.any(Number));
      expect(health.timestamp).toEqual(expect.any(String));
    });

    it('should stay ok with zero depths when only the depth query fails', async () => {
      queue.queueDepth.mockRejectedValueOnce(new Error('relation does not exist'));
      const health = await appController.getAdminHealth({ tenantId: 'tenant-a' } as never);
      expect(queue.queueDepth).toHaveBeenCalledWith('tenant-a');
      expect(health.status).toBe('ok');
      expect(health.database).toBe('ok');
      expect(health.queueDepth).toBe(0);
      expect(health.deadLetterCount).toBe(0);
    });
  });
});
