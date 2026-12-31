import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PortsModule } from '../ports/ports.module';
import { DeliveryAdminController } from './delivery-admin.controller';
import { DeliveryAdmissionService } from './delivery-admission.service';
import {
  DeliveryNodeController,
  DeliveryReadController,
} from './delivery.controller';
import { DeliveryDispositionController } from './delivery-disposition.controller';
import { DeliveryDispositionService } from './delivery-disposition.service';
import { DeliveryEvidenceService } from './delivery-evidence.service';
import { DeliveryNodeGuard } from './delivery-node.guard';
import { DeliveryOperatorService } from './delivery-operator.service';
import { DeliveryProvisioningService } from './delivery-provisioning.service';
import { DeliveryReconcileEvidenceController } from './delivery-reconcile-evidence.controller';

/**
 * DeliveryModule — S1 server admission / delivery evidence. Owns
 * delivery_nodes, delivery_registrations, delivery_route_ownership,
 * delivery_attempts and delivery_evidence_events. Default route for
 * every recipient stays legacy; nothing here injects, spawns or
 * ACKs — it only grants/denies admission and records evidence.
 */
@Module({
  imports: [AuthModule, PortsModule],
  controllers: [
    DeliveryNodeController,
    DeliveryReadController,
    DeliveryAdminController,
    DeliveryReconcileEvidenceController,
    DeliveryDispositionController,
  ],
  providers: [
    DeliveryAdmissionService,
    DeliveryDispositionService,
    DeliveryEvidenceService,
    DeliveryOperatorService,
    DeliveryProvisioningService,
    DeliveryNodeGuard,
  ],
  exports: [DeliveryAdmissionService, DeliveryEvidenceService],
})
export class DeliveryModule {}
