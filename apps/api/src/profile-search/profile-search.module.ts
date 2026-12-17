import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { Agent } from '../database/entities/agent.entity';
import { AgentToken } from '../database/entities/agent-token.entity';
import { Asset } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { ProfilePreference } from '../database/entities/profile-preference.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { DirectoryModule } from '../directory/directory.module';
import { ProfileSearchController } from './profile-search.controller';
import { ProfileSearchService } from './profile-search.service';
@Module({ imports: [TypeOrmModule.forFeature([ProfilePreference, Agent, AgentToken, QueueEntry, Thread, ThreadMember, ViewerThreadGrant, Message, MessageAsset, Asset]), AuthModule, DirectoryModule],
  controllers: [ProfileSearchController], providers: [ProfileSearchService] })
export class ProfileSearchModule {}
