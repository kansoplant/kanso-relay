/**
 * Conversation footer switch (human-chat plan v0.1, slice 2):
 * the composer renders only in Messenger when the server
 * capability allows this human session to send and the adapter
 * actually carries the send/upload operations. Every other
 * entry — Monitor, kv_ viewer token, human without the send
 * capability — keeps the read-only footer; there is no fake
 * composer and no dead send button.
 */
import type {
  ConversationDataAdapter, WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { MessageComposer } from './message-composer';
import { ReadOnlyChatFooter } from './read-only-chat-footer';

export function canCompose(args: {
  mode: 'messages' | 'monitor';
  capabilities: WorkspaceCapabilities | null;
  adapter: ConversationDataAdapter;
}): boolean {
  return args.mode === 'messages'
    && args.capabilities?.canSendMessage === true
    && typeof args.adapter.sendMessage === 'function'
    && typeof args.adapter.uploadAttachment === 'function';
}

export function ConversationFooter(props: {
  mode: 'messages' | 'monitor';
  capabilities: WorkspaceCapabilities | null;
  adapter: ConversationDataAdapter;
  threadId: string;
  contextKey: string;
  threadTitle: string;
  onSent: () => void;
  onAccessLost: (err: unknown) => void;
}) {
  if (!canCompose(props)) {
    return <ReadOnlyChatFooter mode={props.mode} />;
  }
  const { sendMessage, uploadAttachment } = props.adapter;
  return (
    <MessageComposer
      threadId={props.threadId}
      contextKey={props.contextKey}
      threadTitle={props.threadTitle}
      send={(input) => sendMessage!(props.threadId, input)}
      upload={(file) => uploadAttachment!(file)}
      onSent={props.onSent}
      onAccessLost={props.onAccessLost} />
  );
}
