import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { assertUuid } from '../common/validation';
import { DeliveryDispositionService } from './delivery-disposition.service';
import {
  validateConfirmRequest,
  validateDeferRequest,
  validateOutstandingCheckRequest,
} from './delivery-disposition.types';
import { CurrentNode, DeliveryNodeGuard } from './delivery-node.guard';
import { AuthenticatedNode } from './delivery.types';

/**
 * Node disposition surface (ADR-0046, G1/G2/G3): defer,
 * disposition-confirm and outstanding-check with the node
 * credential only. Controllers validate shape; the service
 * enforces binding semantics (ES-22).
 */
@Controller()
@UseGuards(DeliveryNodeGuard)
export class DeliveryDispositionController {
  constructor(private readonly disposition: DeliveryDispositionService) {}

  @Post('deliveries/:deliveryId/attempts/:attemptId/defer')
  @HttpCode(200)
  defer(
    @CurrentNode() node: AuthenticatedNode,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disposition.defer(
      node,
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      validateDeferRequest(body ?? {}),
    );
  }

  @Post('deliveries/:deliveryId/attempts/:attemptId/disposition-confirm')
  @HttpCode(200)
  confirm(
    @CurrentNode() node: AuthenticatedNode,
    @Param('deliveryId') deliveryId: string,
    @Param('attemptId') attemptId: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disposition.confirm(
      node,
      assertUuid(deliveryId, 'deliveryId'),
      assertUuid(attemptId, 'attemptId'),
      validateConfirmRequest(body ?? {}),
    );
  }

  @Post('node/outstanding-check')
  @HttpCode(200)
  outstandingCheck(
    @CurrentNode() node: AuthenticatedNode,
    @Body() body: Record<string, unknown>,
  ) {
    return this.disposition.outstandingCheck(
      node,
      validateOutstandingCheckRequest(body ?? {}),
    );
  }
}
