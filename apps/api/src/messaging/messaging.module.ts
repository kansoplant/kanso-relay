import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CryptoModule } from '../crypto/crypto.module';
import { PortsModule } from '../ports/ports.module';
import { MessagesController } from './messages.controller';
import { MessagingService } from './messaging.service';
import { ThreadsController } from './threads.controller';

/** MessagingModule — threads + messages. Exports MessagingService for REST/MCP. */
@Module({
  imports: [CryptoModule, PortsModule, AuthModule],
  controllers: [ThreadsController, MessagesController],
  providers: [MessagingService],
  exports: [MessagingService],
})
export class MessagingModule {}
