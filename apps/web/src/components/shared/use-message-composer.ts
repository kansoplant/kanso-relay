/**
 * Composer state machine (ES-22: the hook thinks, the component
 * displays). Owns the draft, attachment uploads, the send
 * attempt and its idempotency key:
 *
 * - A failed send keeps the draft and attachments untouched;
 *   retrying the unchanged payload reuses the same
 *   idempotency key, so the server returns the original
 *   message instead of creating a duplicate. Editing the
 *   payload after a failure mints a fresh key.
 * - Changing thread or security context (identity/access/
 *   mode epoch) clears draft, attachments and error during
 *   render, before paint — a draft never survives into another
 *   thread or past an access loss. Late upload/send results
 *   from the old context are dropped by the same key guard.
 * - 401/403/404 from send/upload is reported via onAccessLost
 *   so the workspace can clear the whole context; the draft
 *   is not kept for a context that no longer exists.
 */
import { useCallback, useRef, useState } from 'react';
import { ASSET_LIMITS } from '@kanso-relay/shared';
import type {
  AssetMessagePart, SendHumanMessageInput,
} from '@/lib/human-chat-api';
import { adapterErrorStatus } from '@/lib/conversation-adapter';
import { showMobileSendButton } from './message-composer-view';

export interface ComposerAttachment {
  id: string;
  name: string;
  sizeBytes: number;
  status: 'uploading' | 'ready' | 'error';
  part?: AssetMessagePart;
  error?: string;
}

export interface UseMessageComposerOptions {
  threadId: string;
  /** Identity + access + mode fingerprint from the workspace. */
  contextKey: string;
  replyToMessageId?: string;
  send: (input: SendHumanMessageInput) => Promise<unknown>;
  upload: (file: File) => Promise<AssetMessagePart>;
  onSent?: () => void;
  onAccessLost?: (err: unknown) => void;
}

function newKey(): string {
  return crypto.randomUUID();
}

export function useMessageComposer(opts: UseMessageComposerOptions) {
  const context = `${opts.contextKey}|${opts.threadId}`;
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] =
    useState<ComposerAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<{ signature: string; key: string } | null>(
    null);
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;
  const contextRef = useRef(context);
  contextRef.current = context;

  // Clear in the render that first sees a new thread/context.
  const [seen, setSeen] = useState(context);
  if (seen !== context) {
    setSeen(context);
    setDraft(''); setAttachments([]); setError(null);
    setSending(false); attemptRef.current = null;
  }

  const readyParts = attachments
    .filter((a) => a.status === 'ready' && a.part)
    .map((a) => a.part as AssetMessagePart);
  const uploading = attachments.some((a) => a.status === 'uploading');
  const canSend = !sending && !uploading
    && (draft.trim().length > 0 || readyParts.length > 0);
  // Mobile pill view-state (ES-22): the component renders this
  // boolean, it never re-derives visibility from draft/files.
  const mobileSendVisible = showMobileSendButton({
    draft,
    attachmentStatuses: attachments.map((a) => a.status),
    sending,
  });

  const addFiles = useCallback((files: FileList | File[]) => {
    const startContext = contextRef.current;
    const list = [...files];
    if (list.length === 0) return;
    const room = ASSET_LIMITS.maxAssetsPerMessage - attachments.length;
    const accepted = list.slice(0, Math.max(room, 0));
    if (accepted.length < list.length) {
      setError(
        `Tối đa ${ASSET_LIMITS.maxAssetsPerMessage} tệp mỗi tin nhắn.`);
    }
    const entries = accepted.map((file) => ({
      id: newKey(), name: file.name, sizeBytes: file.size,
      status: 'uploading' as const, file,
    }));
    setAttachments((prev) => [...prev, ...entries.map((entry) => ({
      id: entry.id, name: entry.name, sizeBytes: entry.sizeBytes,
      status: entry.status,
    }))]);
    for (const entry of entries) {
      callbacksRef.current.upload(entry.file)
        .then((part) => {
          if (contextRef.current !== startContext) return;
          setAttachments((cur) => cur.map((a) => a.id === entry.id
            ? { ...a, status: 'ready' as const, part } : a));
        })
        .catch((err: unknown) => {
          if (contextRef.current !== startContext) return;
          const status = adapterErrorStatus(err);
          if (status === 401 || status === 403 || status === 404) {
            callbacksRef.current.onAccessLost?.(err);
            return;
          }
          setAttachments((cur) => cur.map((a) => a.id === entry.id
            ? {
              ...a, status: 'error' as const,
              error: err instanceof Error
                ? err.message : 'Không tải được tệp này.',
            } : a));
        });
    }
  }, [attachments.length]);

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  const send = useCallback(async () => {
    const startContext = contextRef.current;
    const text = draft.trim();
    const parts = readyParts;
    if (sending || uploading || (!text && parts.length === 0)) return;
    const signature = JSON.stringify({
      text, assets: parts.map((p) => p.assetId),
      replyTo: callbacksRef.current.replyToMessageId ?? null,
    });
    if (attemptRef.current?.signature !== signature) {
      attemptRef.current = { signature, key: newKey() };
    }
    setSending(true); setError(null);
    try {
      await callbacksRef.current.send({
        text: text || undefined, attachments: parts,
        idempotencyKey: attemptRef.current.key,
        replyToMessageId: callbacksRef.current.replyToMessageId,
      });
      if (contextRef.current !== startContext) return;
      attemptRef.current = null;
      setDraft(''); setAttachments([]);
      callbacksRef.current.onSent?.();
    } catch (err) {
      if (contextRef.current !== startContext) return;
      const status = adapterErrorStatus(err);
      if (status === 401 || status === 403 || status === 404) {
        callbacksRef.current.onAccessLost?.(err);
        return;
      }
      // Draft, attachments and the attempt key stay for retry.
      setError(err instanceof Error
        ? err.message : 'Không gửi được tin nhắn. Thử lại nhé.');
    } finally {
      if (contextRef.current === startContext) setSending(false);
    }
  }, [draft, readyParts, sending, uploading]);

  return {
    draft, setDraft, attachments, addFiles, removeAttachment,
    sending, uploading, error, canSend, mobileSendVisible, send,
  };
}
