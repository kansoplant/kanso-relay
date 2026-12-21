import { useCallback, useRef } from 'react';
import type {
  ConversationDataAdapter,
} from '@/lib/conversation-adapter';
import type { ViewerMode } from '@kanso-relay/shared';

/**
 * A pending download is bound to the identity/transport/mode/
 * thread (and context epoch) it started in: a stale failure —
 * e.g. a 404 arriving after the user opened another thread —
 * must not clear the newly opened thread. Only a failure in
 * the still-current context is handed to onFailure, which
 * performs access-loss clearing.
 */
export function useBoundDownload(opts: {
  adapter: ConversationDataAdapter;
  identityKey: string;
  mode: ViewerMode;
  threadId: string | null;
  epochRef: { current: number };
  onFailure: (err: unknown, threadId?: string) => boolean;
}) {
  const { adapter, identityKey, mode, threadId, epochRef } = opts;
  const current = useRef({ adapter, identityKey, mode, threadId });
  current.current = { adapter, identityKey, mode, threadId };

  return useCallback(async (assetId: string) => {
    const started = {
      adapter, identityKey, mode, threadId, epoch: epochRef.current,
    };
    try {
      return await adapter.downloadAsset(assetId);
    } catch (err) {
      const now = current.current;
      const stillCurrent = now.adapter === started.adapter
        && now.identityKey === started.identityKey
        && now.mode === started.mode
        && now.threadId === started.threadId
        && epochRef.current === started.epoch;
      if (stillCurrent) opts.onFailure(err, started.threadId ?? undefined);
      throw err;
    }
  }, [adapter, identityKey, mode, threadId, epochRef, opts]);
}
