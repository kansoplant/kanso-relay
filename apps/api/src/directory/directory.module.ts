import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent } from '../database/entities/agent.entity';
import { AgentToken } from '../database/entities/agent-token.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { Department } from '../database/entities/department.entity';
import { DepartmentMember } from '../database/entities/department-member.entity';
import { AuthModule } from '../auth/auth.module';
import { DirectoryController } from './directory.controller';
import { DirectoryService } from './directory.service';
@Module({imports:[TypeOrmModule.forFeature([Agent,AgentToken,ViewerToken,Department,DepartmentMember]),AuthModule],controllers:[DirectoryController],providers:[DirectoryService],exports:[DirectoryService]})
export class DirectoryModule {}
