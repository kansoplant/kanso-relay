import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import { assertUuid } from '../common/validation';
import { DeliveryEvidenceService } from './delivery-evidence.service';
import { validateEvidenceRequest } from './delivery.types';

/**
 * Late-evidence reconcile (admin scope only): append exact evidence
 * to a historical attempt whose original node can no longer act
 * (revoked). A revoked node credential is not an agent token and
 * is denied here; a messaging-scope agent is denied by AdminGuard.
 * This grants no admission/inject rights — see
 * DeliveryEvidenceService.reconcileEvidence.
 */
@Controller()
@UseGuards(BearerAuthGuard, RejectViewerGuard, AdminGuard)
export class DeliveryReconcileEvidenceController {
  constructor(private readonly evidence: DeliveryEvidenceService) {}

  @Post('deliveries/:deliveryId/attempts/:attemptId/reconcile-evidence')
  @HttpCode(200)
  reconcileEvidence(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.evidence.reconcileEvidence(
      { agentId: agent.agentId, handle: agent.handle, tenantId: agent.tenantId },
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      validateEvidenceRequest(body ?? {}),
    );
  }
}
