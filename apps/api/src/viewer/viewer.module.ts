import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { AuditModule } from '../audit/audit.module';
import { AssetsModule } from '../assets/assets.module';
import { AuthModule } from '../auth/auth.module';
import { MessagingModule } from '../messaging/messaging.module';
import { ViewerAdminController } from './viewer-admin.controller';
import { ViewerController } from './viewer.controller';
import { ViewerService } from './viewer.service';

@Module({
  imports: [TypeOrmModule.forFeature([Agent, ThreadMember, ViewerThreadGrant, ViewerToken]), AuthModule, AuditModule, AssetsModule, MessagingModule],
  controllers: [ViewerController, ViewerAdminController],
  providers: [ViewerService],
})
export class ViewerModule {}
