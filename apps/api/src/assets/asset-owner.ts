/**
 * Asset owner principal (ADR-0033): an asset is owned by exactly one
 * agent or one human in one tenant. Legacy agent methods build the
 * agent ref; human routes build the human ref from the session
 * principal — never from client fields.
 */
import type { PrincipalDto } from '@kanso-relay/shared';
import type { Asset } from '../database/entities/asset.entity';
import { agentPrincipalDto, humanPrincipalDto } from '../messaging/principal';

export type AssetOwnerRef =
  | { kind: 'agent'; agentId: string }
  | { kind: 'human'; userId: string; organizationId: string; displayName: string | null };

export function assetOwnedBy(asset: Asset, owner: AssetOwnerRef): boolean {
  return owner.kind === 'agent'
    ? asset.ownerPrincipalKind !== 'human' && asset.ownerAgentId === owner.agentId
    : asset.ownerPrincipalKind === 'human' &&
        asset.ownerHumanUserId === owner.userId &&
        asset.tenantId === owner.organizationId;
}

export function ownerPrincipalDto(
  asset: Asset,
  agent?: { handle: string; displayName?: string | null; title?: string | null },
): PrincipalDto {
  if (asset.ownerPrincipalKind === 'human' && asset.ownerHumanUserId) {
    return humanPrincipalDto(asset.ownerHumanUserId, asset.ownerDisplayName ?? null);
  }
  return agentPrincipalDto({
    id: asset.ownerAgentId ?? 'unknown',
    handle: agent?.handle ?? 'unknown',
    displayName: agent?.displayName ?? null,
    title: agent?.title ?? null,
  });
}
