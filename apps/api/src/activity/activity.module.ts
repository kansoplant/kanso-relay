import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { AuditLog } from '../database/entities/audit-log.entity';
import { Message } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { MessageDispositionRecord } from '../database/entities/message-disposition.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { AuthModule } from '../auth/auth.module';
import { ActivityController } from './activity.controller';
import { ActivityService } from './activity.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Agent, AuditLog, Thread, ThreadMember, Message, QueueEntry, MessageDispositionRecord, ViewerThreadGrant]),
    AuthModule,
  ],
  controllers: [ActivityController],
  providers: [ActivityService],
  exports: [ActivityService],
})
export class ActivityModule {}
