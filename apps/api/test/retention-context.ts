import { DataSource } from 'typeorm';
import { Agent } from '../src/database/entities/agent.entity';
import { MessagingService } from '../src/messaging/messaging.service';
import { QueueService } from '../src/queue/queue.service';
import { RetentionService } from '../src/retention/retention.service';

export interface RetentionContext {
  messaging: MessagingService;
  queue: QueueService;
  retention: RetentionService;
  ds: DataSource;
  hanah: Agent;
  peter: Agent;
  ethan: Agent;
  expireLease: (entryId: string) => Promise<void>;
  clearRetryAt: (entryId: string) => Promise<void>;
}
