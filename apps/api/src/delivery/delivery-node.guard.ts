import {
  CanActivate,
  ExecutionContext,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { extractBearerToken, hashAgentToken } from '../auth/token.util';
import { ForbiddenError, UnauthorizedError } from '../common/errors';
import {
  DeliveryNode,
  DeliveryNodeStatus,
} from '../database/entities/delivery-node.entity';
import type { AuthenticatedNode, RequestWithNode } from './delivery.types';

/**
 * Node credential guard (S1 §5.3, §12). A node token (`kn_…`) is a
 * separate credential class from agent/admin/viewer tokens: agent
 * tokens do not authenticate here, and a node token authenticates
 * nowhere else. Revocation is effective immediately for new
 * admission/evidence calls.
 */
@Injectable()
export class DeliveryNodeGuard implements CanActivate {
  constructor(private readonly dataSource: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithNode>();
    const token = extractBearerToken(
      request.headers?.authorization as string | undefined,
    );
    if (!token || !token.startsWith('kn_')) {
      throw new UnauthorizedError('Node credential required');
    }
    const node = await this.dataSource.getRepository(DeliveryNode).findOne({
      where: { tokenHash: hashAgentToken(token) },
    });
    if (!node) {
      throw new UnauthorizedError('Invalid node credential');
    }
    if (node.status !== DeliveryNodeStatus.Active) {
      throw new ForbiddenError('Node credential revoked', {
        code: 'registration_revoked',
      });
    }
    request.deliveryNode = {
      nodeId: node.id,
      tenantId: node.tenantId,
      name: node.name,
    };
    return true;
  }
}

export const CurrentNode = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedNode => {
    const request = ctx.switchToHttp().getRequest<RequestWithNode>();
    return request.deliveryNode as AuthenticatedNode;
  },
);
