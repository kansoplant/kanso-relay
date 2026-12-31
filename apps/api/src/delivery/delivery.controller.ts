import {
  Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AdminGuard } from '../auth/admin.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import { ValidationError } from '../common/errors';
import { assertUuid } from '../common/validation';
import { TokenScope } from '../database/entities/agent-token.entity';
import { DeliveryAdmissionService } from './delivery-admission.service';
import { DeliveryEvidenceService } from './delivery-evidence.service';
import { CurrentNode, DeliveryNodeGuard } from './delivery-node.guard';
import { getDeliveryStatus, listDeliveryHolds } from './delivery-reads';
import {
  AuthenticatedNode,
  validateAdmissionRequest,
  validateEvidenceRequest,
} from './delivery.types';

/**
 * Node surface (S1 §9.1): admission CAS + evidence submission with
 * the node credential only. Controllers validate shape; services
 * enforce binding semantics (ES-22).
 */
@Controller('deliveries')
@UseGuards(DeliveryNodeGuard)
export class DeliveryNodeController {
  constructor(
    private readonly admission: DeliveryAdmissionService,
    private readonly evidence: DeliveryEvidenceService,
  ) {}

  @Post(':deliveryId/attempts/:attemptId/admission')
  @HttpCode(200)
  requestAdmission(
    @CurrentNode() node: AuthenticatedNode,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.admission.requestAdmission(
      node,
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      validateAdmissionRequest(body ?? {}),
    );
  }

  @Get(':deliveryId/attempts/:attemptId/admission')
  lookupAdmission(
    @CurrentNode() node: AuthenticatedNode,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Query('commandId') commandId: string,
  ) {
    return this.admission.lookupAdmission(
      node,
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      assertUuid(commandId, 'commandId'),
    );
  }

  @Post(':deliveryId/attempts/:attemptId/evidence')
  @HttpCode(200)
  submitEvidence(
    @CurrentNode() node: AuthenticatedNode,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.evidence.submitEvidence(
      node,
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      validateEvidenceRequest(body ?? {}),
    );
  }
}

/** Redacted status/holds read surface for agent + operator. */
@Controller()
export class DeliveryReadController {
  constructor(private readonly dataSource: DataSource) {}

  @Get('deliveries/:deliveryId')
  @UseGuards(BearerAuthGuard, RejectViewerGuard)
  getDelivery(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('deliveryId') deliveryId: string,
  ) {
    return getDeliveryStatus(
      this.dataSource,
      assertUuid(deliveryId, 'deliveryId'),
      {
        tenantId: agent.tenantId,
        recipientAgentId:
          agent.scope === TokenScope.Admin ? undefined : agent.agentId,
      },
    );
  }

  /** G4 ack-status lookup: same redacted view, ack fields only. */
  @Get('deliveries/:deliveryId/ack-status')
  @UseGuards(BearerAuthGuard, RejectViewerGuard)
  async ackStatus(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('deliveryId') deliveryId: string,
  ) {
    const view = await getDeliveryStatus(
      this.dataSource,
      assertUuid(deliveryId, 'deliveryId'),
      {
        tenantId: agent.tenantId,
        recipientAgentId:
          agent.scope === TokenScope.Admin ? undefined : agent.agentId,
      },
    );
    return {
      deliveryId: view.deliveryId,
      queueState: view.queueState,
      batchId: view.batchId,
      ackedAt: view.ackedAt,
      attemptEvidenceState: view.attemptEvidenceState,
    };
  }

  @Get('delivery-holds')
  @UseGuards(BearerAuthGuard, RejectViewerGuard, AdminGuard)
  listHolds(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Query('state') state: string | undefined,
    @Query('limit') limit: string | undefined,
  ) {
    if (state !== undefined && state !== 'in_doubt') {
      throw new ValidationError('state must be in_doubt');
    }
    return listDeliveryHolds(
      this.dataSource,
      agent.tenantId,
      limit ? Number(limit) : 50,
    ).then((holds) => ({ holds }));
  }
}
