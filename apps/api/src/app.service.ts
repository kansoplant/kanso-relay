import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { AdminHealthResponse, HealthResponse } from '@kanso-relay/shared';
import { QueueService } from './queue/queue.service';

/**
 * AppService — `GET /health` (rest.md §5.1) and `GET /admin/health`.
 *
 * - `database: ok` when a probe query succeeds, `error` otherwise;
 *   `status` is `degraded` (still HTTP 200) when the database is down,
 *   so a load balancer can tell a degraded service from a crash.
 * - The public shape is minimal on purpose (finding 4.7c): queue
 *   depth is operational detail and is only exposed on the
 *   admin-authenticated endpoint.
 * - `queueDepth` / `deadLetterCount` (admin only) come from
 *   `QueueService` and are best-effort: if the depth query fails
 *   (e.g. tables not migrated yet) they stay 0 and do not by
 *   themselves flip the status — the `database` flag already reports
 *   connectivity.
 */
@Injectable()
export class AppService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly queue: QueueService,
  ) {}

  async getHealth(): Promise<HealthResponse> {
    const database = await this.probeDatabase();
    return {
      status: database === 'ok' ? 'ok' : 'degraded',
      version: process.env.APP_VERSION ?? '0.1.0',
      uptimeSeconds: Math.floor(process.uptime()),
      database,
      timestamp: new Date().toISOString(),
    };
  }

  async getAdminHealth(tenantId: string): Promise<AdminHealthResponse> {
    const database = await this.probeDatabase();

    let queueDepth = 0;
    let deadLetterCount = 0;
    try {
      const depth = await this.queue.queueDepth(tenantId);
      queueDepth = depth.totalPending + depth.totalClaimed;
      deadLetterCount = depth.totalDeadLetter;
    } catch {
      // Best-effort only; see class docs.
    }

    return {
      status: database === 'ok' ? 'ok' : 'degraded',
      version: process.env.APP_VERSION ?? '0.1.0',
      uptimeSeconds: Math.floor(process.uptime()),
      database,
      queueDepth,
      deadLetterCount,
      timestamp: new Date().toISOString(),
    };
  }

  private async probeDatabase(): Promise<'ok' | 'error'> {
    try {
      await this.dataSource.query('SELECT 1');
      return 'ok';
    } catch {
      return 'error';
    }
  }
}
