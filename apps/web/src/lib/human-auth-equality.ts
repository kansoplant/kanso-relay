/**
 * Exhaustive primitive equality for the human-auth poll commit
 * (30s flash fix, Layer 1). Every DTO field is compared
 * explicitly — no JSON.stringify, no cast — and the comparator
 * records are keyed by `keyof` the DTO, so adding, removing or
 * renaming a DTO field fails typecheck until the new field is
 * compared here. A field that changes type away from a
 * primitive must get a deliberate comparator, never `===` on a
 * fresh object by accident.
 */
import type {
  HumanRoutingCapabilityDto, IdentityCapabilitiesDto,
} from './human-session-api';

type FieldComparators<T> = {
  [K in keyof T]: (a: T[K], b: T[K]) => boolean;
};

const samePrimitive = <T>(a: T, b: T): boolean => a === b;

const capabilityComparators: FieldComparators<IdentityCapabilitiesDto> = {
  identityEnabled: samePrimitive,
  mailEnabled: samePrimitive,
  googleAvailable: samePrimitive,
  viewerFallbackEnabled: samePrimitive,
};

export function identityCapabilitiesEqual(
  a: IdentityCapabilitiesDto,
  b: IdentityCapabilitiesDto,
): boolean {
  return capabilityComparators.identityEnabled(
    a.identityEnabled, b.identityEnabled)
    && capabilityComparators.mailEnabled(a.mailEnabled, b.mailEnabled)
    && capabilityComparators.googleAvailable(
      a.googleAvailable, b.googleAvailable)
    && capabilityComparators.viewerFallbackEnabled(
      a.viewerFallbackEnabled, b.viewerFallbackEnabled);
}

const routingComparators: FieldComparators<HumanRoutingCapabilityDto> = {
  userId: samePrimitive,
  email: samePrimitive,
  displayName: samePrimitive,
  organizationId: samePrimitive,
  role: samePrimitive,
  gate: samePrimitive,
  landing: samePrimitive,
  canMessages: samePrimitive,
  canSendMessage: samePrimitive,
  canMonitor: samePrimitive,
  monitorScope: samePrimitive,
};

export function humanRoutingEqual(
  a: HumanRoutingCapabilityDto,
  b: HumanRoutingCapabilityDto,
): boolean {
  return routingComparators.userId(a.userId, b.userId)
    && routingComparators.email(a.email, b.email)
    && routingComparators.displayName(a.displayName, b.displayName)
    && routingComparators.organizationId(
      a.organizationId, b.organizationId)
    && routingComparators.role(a.role, b.role)
    && routingComparators.gate(a.gate, b.gate)
    && routingComparators.landing(a.landing, b.landing)
    && routingComparators.canMessages(a.canMessages, b.canMessages)
    && routingComparators.canSendMessage(
      a.canSendMessage, b.canSendMessage)
    && routingComparators.canMonitor(a.canMonitor, b.canMonitor)
    && routingComparators.monitorScope(a.monitorScope, b.monitorScope);
}
