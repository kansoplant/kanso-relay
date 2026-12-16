import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CryptoModule } from '../crypto/crypto.module';
import { PortsModule } from '../ports/ports.module';
import { MessagesController } from './messages.controller';
import { MessagingService } from './messaging.service';
import { ThreadsController } from './threads.controller';
import { ViewerContentReader } from './viewer-content-reader';

/** MessagingModule — threads + messages. Exports MessagingService for REST/MCP. */
@Module({
  imports: [CryptoModule, PortsModule, AuthModule],
  controllers: [ThreadsController, MessagesController],
  providers: [MessagingService, ViewerContentReader],
  exports: [MessagingService, ViewerContentReader],
})
export class MessagingModule {}
