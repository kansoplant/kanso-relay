/**
 * "Cuộc trò chuyện mới" entry in the Messenger list column
 * (human-chat v0.1, Owner-only). The workspace renders this
 * only when the capability + Owner manager exist, so
 * delegated admin/member, Monitor-only and kv_ sessions
 * never see the button. Full-width labelled button under
 * the list header: usable on desktop and mobile, 44px
 * touch height, no overflow at 360–390px. After creation
 * the parent navigates to the thread and reloads the list;
 * this control then moves focus into the composer (after
 * the dialog's own focus-restore to this button).
 */
import { useEffect, useState } from 'react';
import type { ThreadDto } from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import type {
  OwnerNewConversationManager,
} from '@/lib/conversation-adapter';
import { NewConversationDialog } from './new-conversation-dialog';

export function NewConversationControl(props: {
  manager: OwnerNewConversationManager;
  /** Currently open thread, to time the composer focus. */
  selectedThreadId: string | null;
  onCreated: (thread: ThreadDto) => void;
}) {
  const [open, setOpen] = useState(false);
  const [focusThreadId, setFocusThreadId] =
    useState<string | null>(null);

  useEffect(() => {
    if (!focusThreadId
      || props.selectedThreadId !== focusThreadId) return;
    const composer = document.getElementById(
      'message-composer-input');
    if (composer instanceof HTMLElement) {
      composer.focus();
      setFocusThreadId(null);
    }
  }, [focusThreadId, props.selectedThreadId]);

  return (
    <>
      <Button type="button"
        className="min-h-11 w-full min-w-0 md:min-h-10"
        onClick={() => setOpen(true)}>
        <svg aria-hidden viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.75"
          strokeLinecap="round">
          <path d="M12 5v14M5 12h14" />
        </svg>
        Cuộc trò chuyện mới
      </Button>
      {open && (
        <NewConversationDialog manager={props.manager}
          onClose={() => setOpen(false)}
          onCreated={(thread) => {
            setFocusThreadId(thread.id);
            setOpen(false);
            props.onCreated(thread);
          }} />
      )}
    </>
  );
}
