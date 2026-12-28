import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { CryptoModule } from '../crypto/crypto.module';
import { HumanSessionGuard } from '../identity/human-session.guard';
import {
  AgentDecisionsController,
  HumanDecisionsController,
} from './decisions.controller';
import { DecisionsService } from './decisions.service';

/**
 * DecisionsModule — decision-card resolve/cancel. Owns the
 * decision state/tombstone/idempotency tables; the request card is
 * registered by the messaging send core in its transaction, and
 * retention drives expiry/artifact purge through the helpers in
 * `decision-retention.ts`.
 */
@Module({
  imports: [AuthModule, AuditModule, CryptoModule],
  controllers: [AgentDecisionsController, HumanDecisionsController],
  providers: [DecisionsService, HumanSessionGuard],
  exports: [DecisionsService],
})
export class DecisionsModule {}
