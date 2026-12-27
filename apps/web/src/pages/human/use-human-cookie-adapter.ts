/**
 * Human cookie adapter identity (30s-flash fix Layer 2): the
 * adapter is rebuilt only when the api or one of the access
 * primitives it captures actually changes. A 30s poll
 * returning a fresh routing object with the same values keeps
 * the previous adapter, so workspace list/conversation/activity
 * effects do not re-run and the open conversation stays put.
 * Any primitive change (canMessages/canMonitor/monitorScope/
 * role/canSendMessage) is a new access context and gets a new
 * adapter. canSendMessage is read structurally: until the
 * backend routing DTO carries it, it stays undefined and the
 * composer stays hidden (no capability is inferred).
 */
import { useMemo } from 'react';
import type { HumanRoutingCapabilityDto } from '@kanso-relay/shared';
import {
  humanCookieAdapter, type ConversationDataAdapter,
} from '@/lib/conversation-adapter';
import type { HumanSessionApi } from '@/lib/human-session-api';

export function useHumanCookieAdapter(
  api: HumanSessionApi,
  routing: HumanRoutingCapabilityDto | null,
): ConversationDataAdapter | null {
  const canMessages = routing?.canMessages;
  const canMonitor = routing?.canMonitor;
  const monitorScope = routing?.monitorScope;
  const role = routing?.role;
  const canSendMessage = (routing as
    { canSendMessage?: boolean } | null)?.canSendMessage;
  return useMemo(() => {
    if (canMessages === undefined || canMonitor === undefined ||
        monitorScope === undefined || role === undefined) {
      return null;
    }
    return humanCookieAdapter(api, {
      canMessages, canMonitor, monitorScope, role, canSendMessage,
    });
  }, [api, canMessages, canMonitor, monitorScope, role,
    canSendMessage]);
}
