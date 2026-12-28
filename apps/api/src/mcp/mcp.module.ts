/**
 * McpModule — `POST /mcp` (docs/api/mcp.md). Wires the MCP transport
 * (`McpController`) and the tool implementations (`McpService`, which
 * calls the same Messaging/Queue/Policy services the REST controllers
 * call — one semantics, two transports).
 */
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MessagingModule } from '../messaging/messaging.module';
import { PolicyModule } from '../policy/policy.module';
import { QueueModule } from '../queue/queue.module';
import { DecisionsModule } from '../decisions/decisions.module';
import { McpController } from './mcp.controller';
import { McpService } from './mcp.service';

@Module({
  imports: [AuthModule, MessagingModule, QueueModule, PolicyModule, DecisionsModule],
  controllers: [McpController],
  providers: [McpService],
  exports: [McpService],
})
export class McpModule {}
