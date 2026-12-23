import { useCallback, useEffect, useRef } from 'react';
import type {
  ConversationDataAdapter,
} from '@/lib/conversation-adapter';
import type { ViewerMode } from '@kanso-relay/shared';

/**
 * A pending download is bound to the identity/transport/mode/
 * access fingerprint/thread (and context epoch) it started in: a stale failure —
 * e.g. a 404 arriving after the user opened another thread —
 * must not clear the newly opened thread. Unmount invalidates
 * the mount generation, so a failure landing after logout +
 * replacement login cannot report identity loss against the
 * new session. Only a failure in the still-current mounted
 * context is handed to onFailure (access-loss clearing); the
 * adapter also receives isCurrent so client-level identity-loss
 * side effects (viewer onUnauthorized) gate on the same check.
 */
export function useBoundDownload(opts: {
  adapter: ConversationDataAdapter;
  identityKey: string;
  accessKey: string;
  mode: ViewerMode;
  threadId: string | null;
  epochRef: { current: number };
  onFailure: (err: unknown, threadId?: string) => boolean;
}) {
  const { adapter, identityKey, accessKey, mode, threadId, epochRef } = opts;
  const current = useRef({ adapter, identityKey, accessKey, mode, threadId });
  current.current = { adapter, identityKey, accessKey, mode, threadId };
  const mountGen = useRef(0);
  useEffect(() => {
    mountGen.current += 1;
    return () => { mountGen.current += 1; };
  }, []);

  return useCallback(async (assetId: string) => {
    const started = {
      adapter, identityKey, accessKey, mode, threadId,
      epoch: epochRef.current, mount: mountGen.current,
    };
    const isCurrent = () => {
      const now = current.current;
      return mountGen.current === started.mount
        && now.adapter === started.adapter
        && now.identityKey === started.identityKey
        && now.accessKey === started.accessKey
        && now.mode === started.mode
        && now.threadId === started.threadId
        && epochRef.current === started.epoch;
    };
    try {
      return await adapter.downloadAsset(assetId, { isCurrent });
    } catch (err) {
      if (isCurrent()) opts.onFailure(err, started.threadId ?? undefined);
      throw err;
    }
  }, [adapter, identityKey, accessKey, mode, threadId, epochRef, opts]);
}
