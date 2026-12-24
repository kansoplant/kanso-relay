/**
 * Messenger read-only footer (visual S1, chốt 5 + plan mục 0):
 * no composer, no send/mic/attach buttons — human sending has no
 * backend yet. On mobile the footer is its own pill stacked
 * above the floating bottom menu (12px from left/right, 8px
 * above the menu, min-height 44px, radius 22px, subtle
 * background, 12/16 text, z-40 under the menu z-50); on desktop
 * it is the plain bar under the timeline. It is plain notice
 * text: not focusable, but readable by screen readers in DOM
 * order after the message list.
 */
import { useRef } from 'react';
import { cn } from '@/lib/utils';
import {
  useMeasuredHeightVar,
} from '@/components/layout/use-measured-height-var';

/**
 * Timeline end padding on mobile (plan mục 0 formula):
 * 12 (bottom inset) + safe-area + measured menu height
 * (--mobile-menu-height) + 8 (gap) + measured footer height
 * (--readonly-footer-height) + 16 (end breathing room),
 * mirrored into
 * scroll-padding-bottom so the last message and keyboard focus
 * are never covered by footer/menu. Desktop keeps py-5.
 */
export const CHAT_TIMELINE_END_PADDING_CLASS = [
  'pb-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px+var(--readonly-footer-height)+16px)]',
  '[scroll-padding-bottom:calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px+var(--readonly-footer-height)+16px)]',
  'md:pb-5 md:[scroll-padding-bottom:0px]',
].join(' ');

export function ReadOnlyChatFooter({ mode }: {
  mode: 'messages' | 'monitor';
}) {
  const footerRef = useRef<HTMLElement | null>(null);
  // Notice text wraps taller at 200% text zoom; timeline end
  // padding follows the measured footer height.
  useMeasuredHeightVar(footerRef, '--readonly-footer-height');
  return (
    <footer
      ref={footerRef}
      data-readonly-chat-footer
      className={cn(
        'fixed inset-x-3 bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)]',
        'z-[var(--z-readonly-footer)] flex min-h-11 items-center gap-2',
        'rounded-[22px] border border-[var(--border-default)]',
        'bg-[var(--bg-subtle)] px-4 py-2',
        'text-[12px] leading-[16px] text-[var(--text-secondary)]',
        'md:static md:min-h-0 md:shrink-0 md:rounded-none md:border-0',
        'md:border-t md:bg-[var(--bg-surface)] md:px-5 md:py-3',
        'md:text-[13px] md:leading-[18px]',
      )}
    >
      {mode === 'monitor' && (
        <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="11" width="18" height="11" rx="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
        </svg>
      )}
      <span>
        {mode === 'monitor'
          ? 'Chỉ xem — Monitor chỉ hiển thị hội thoại giữa các agent được cấp quyền.'
          : 'Chỉ xem — chưa gửi tin được từ giao diện này.'}
      </span>
    </footer>
  );
}
