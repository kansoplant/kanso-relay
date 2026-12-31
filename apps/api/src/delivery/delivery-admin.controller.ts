import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { BearerAuthGuard } from '../auth/bearer-auth.guard';
import { CurrentAgent } from '../auth/current-agent.decorator';
import { RejectViewerGuard } from '../auth/viewer.guard';
import { ValidationError } from '../common/errors';
import { assertUuid } from '../common/validation';
import { DeliveryRouteMode } from '../database/entities/delivery-registration.entity';
import { DeliveryOperatorService } from './delivery-operator.service';
import { DeliveryProvisioningService } from './delivery-provisioning.service';

/**
 * Operator/admin surface (S1 §9.1): provisioning, cutover, revoke,
 * reconcile, redeliver. Admin scope only; every mutation audited
 * in the services. No content access anywhere on this surface.
 */
@Controller()
@UseGuards(BearerAuthGuard, RejectViewerGuard, AdminGuard)
export class DeliveryAdminController {
  constructor(
    private readonly provisioning: DeliveryProvisioningService,
    private readonly operator: DeliveryOperatorService,
  ) {}

  private actor(agent: AuthenticatedAgent) {
    return {
      agentId: agent.agentId,
      handle: agent.handle,
      tenantId: agent.tenantId,
    };
  }

  @Post('delivery-nodes')
  createNode(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Body() body: Record<string, unknown>,
  ) {
    return this.provisioning.createNode(
      this.actor(agent),
      String(body?.name ?? ''),
    );
  }

  @Post('delivery-nodes/:nodeId/revoke')
  @HttpCode(200)
  revokeNode(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('nodeId') nodeId: string,
  ) {
    return this.operator.revokeNode(
      this.actor(agent),
      assertUuid(nodeId, 'nodeId'),
    );
  }

  @Post('delivery-registrations')
  createRegistration(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Body() body: Record<string, unknown>,
  ) {
    return this.provisioning.createRegistration(this.actor(agent), body ?? {});
  }

  @Post('delivery-registrations/:registrationId/revoke')
  @HttpCode(200)
  revokeRegistration(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('registrationId') registrationId: string,
  ) {
    return this.operator.revokeRegistration(
      this.actor(agent),
      assertUuid(registrationId, 'registrationId'),
    );
  }

  @Put('delivery-routes/:recipientAgentId')
  setRoute(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('recipientAgentId') recipientAgentId: string,
    @Body() body: Record<string, unknown>,
  ) {
    const routeMode = body?.routeMode;
    if (
      routeMode !== DeliveryRouteMode.Legacy &&
      routeMode !== DeliveryRouteMode.AdmissionRequired
    ) {
      throw new ValidationError(
        'routeMode must be legacy|admission_required',
      );
    }
    const expectedEpoch = body?.expectedEpoch;
    if (
      expectedEpoch !== undefined &&
      expectedEpoch !== null &&
      (!Number.isSafeInteger(expectedEpoch) || (expectedEpoch as number) < 0)
    ) {
      throw new ValidationError(
        'expectedEpoch must be a non-negative integer when present',
      );
    }
    return this.provisioning.setRoute(
      this.actor(agent),
      assertUuid(recipientAgentId, 'recipientAgentId'),
      routeMode,
      body?.registrationId
        ? assertUuid(body.registrationId, 'registrationId')
        : null,
      (expectedEpoch as number | null | undefined) ?? null,
    );
  }

  @Post('deliveries/:deliveryId/reconcile')
  @HttpCode(200)
  reconcile(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('deliveryId') deliveryId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.operator.reconcile(
      this.actor(agent),
      assertUuid(deliveryId, 'deliveryId'),
      body ?? {},
    );
  }

  @Post('deliveries/:deliveryId/redeliver')
  @HttpCode(200)
  redeliver(
    @CurrentAgent() agent: AuthenticatedAgent,
    @Param('deliveryId') deliveryId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.operator.redeliver(
      this.actor(agent),
      assertUuid(deliveryId, 'deliveryId'),
      body ?? {},
    );
  }
}
