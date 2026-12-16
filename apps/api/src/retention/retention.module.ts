import { Module } from '@nestjs/common';
import { AssetsModule } from '../assets/assets.module';
import { PortsModule } from '../ports/ports.module';
import { RetentionService } from './retention.service';

/**
 * RetentionModule — daily TTL purge job.
 * Runs on a `setInterval` (no `@nestjs/schedule` dependency).
 */
@Module({
  imports: [PortsModule, AssetsModule],
  providers: [RetentionService],
  exports: [RetentionService],
})
export class RetentionModule {}
