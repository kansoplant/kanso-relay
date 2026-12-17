import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { Message } from '../database/entities/message.entity';
import { NotificationRead } from '../database/entities/notification-read.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { AuthModule } from '../auth/auth.module';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
@Module({ imports: [TypeOrmModule.forFeature([Agent, Message, NotificationRead, QueueEntry, ThreadMember, ViewerThreadGrant]), AuthModule],
  controllers: [NotificationsController], providers: [NotificationsService] })
export class NotificationsModule {}
