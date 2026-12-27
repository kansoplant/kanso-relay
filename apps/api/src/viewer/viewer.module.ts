import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { HumanThreadGrant } from '../database/entities/human-thread-grant.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { ActivityModule } from '../activity/activity.module';
import { AuditModule } from '../audit/audit.module';
import { AssetsModule } from '../assets/assets.module';
import { AuthModule } from '../auth/auth.module';
import { HumanSessionGuard } from '../identity/human-session.guard';
import { MessagingModule } from '../messaging/messaging.module';
import { HumanViewerController } from './human-viewer.controller';
import { HumanViewerService } from './human-viewer.service';
import { HumanChatController } from './human-chat.controller';
import { HumanChatService } from './human-chat.service';
import { ViewerAdminController } from './viewer-admin.controller';
import { ViewerController } from './viewer.controller';
import { ViewerService } from './viewer.service';

/**
 * ViewerModule: kv_ Bearer viewer routes plus, from M9 Slice 4,
 * the human cookie-session Messages/Monitor routes. The human
 * guard resolves IdentityService/config from the global
 * IdentityModule (single step-up proof store); when identity is
 * disabled the human routes answer 404 identity_disabled.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Agent, Thread, ThreadMember, ViewerThreadGrant, ViewerToken,
      HumanThreadGrant,
    ]),
    AuthModule, AuditModule, AssetsModule, MessagingModule, ActivityModule,
  ],
  controllers: [ViewerController, ViewerAdminController, HumanViewerController, HumanChatController],
  providers: [ViewerService, HumanViewerService, HumanChatService, HumanSessionGuard],
})
export class ViewerModule {}
