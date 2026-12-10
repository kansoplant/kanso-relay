import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CryptoModule } from '../crypto/crypto.module';
import { PortsModule } from '../ports/ports.module';
import { QueueController } from './queue.controller';
import { QueueService } from './queue.service';

/** QueueModule — claim/lease, ack, retry/requeue, dead-letter. */
@Module({
  imports: [CryptoModule, PortsModule, AuthModule],
  controllers: [QueueController],
  providers: [QueueService],
  exports: [QueueService],
})
export class QueueModule {}
