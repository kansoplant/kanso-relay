import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ForbiddenError, ValidationError } from '../common/errors';
import { assertEnum } from '../common/validation';
import { DirectoryService } from './directory.service';
@Controller('directory') @UseGuards(BearerAuthGuard)
export class DirectoryController {
 constructor(private readonly directory:DirectoryService){}
 @Get() list(@CurrentAgent() user:AuthenticatedAgent,@Query() q:Record<string,unknown>){
  if(user.scope==='viewer') throw new ForbiddenError('Directory is not available to Monitor-only viewers');
  const kind=assertEnum(q.kind,['human','agent','department'] as const,'kind');
  const status=assertEnum(q.status,['active','inactive'] as const,'status');
  if(q.search!==undefined&&(typeof q.search!=='string'||q.search.length>100)) throw new ValidationError('Invalid search');
  return this.directory.list({kind,status,search:q.search as string|undefined,tenantId:user.tenantId});
 }
}
