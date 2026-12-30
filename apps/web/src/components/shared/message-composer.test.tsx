/**
 * Composer behaviour on simulated data only: Enter/Shift+Enter,
 * sending/error/retry with a stable idempotency key, attachment
 * chips, draft clearing on thread/context change, and the
 * footer switch (Monitor / no capability = read-only, no fake
 * composer).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_MOBILE_POSITION_CLASS,
  COMPOSER_TIMELINE_END_PADDING_CLASS,
  MessageComposer,
} from './message-composer';
import { ConversationFooter } from './conversation-footer';
import { ApiError } from '@/lib/api';
import type { ConversationDataAdapter } from '@/lib/conversation-adapter';
import type {
  AssetMessagePart, SendHumanMessageInput,
} from '@/lib/human-chat-api';

type SendFn = (input: SendHumanMessageInput) => Promise<unknown>;
type UploadFn = (file: File) => Promise<AssetMessagePart>;

const PART: AssetMessagePart = {
  type: 'file', assetId: '3f8a2c1e-0000-4000-8000-000000000040',
  filename: 'dac-ta.pdf', mimeType: 'application/pdf',
  sizeBytes: 2048, sha256: 'a'.repeat(64),
};

function renderComposer(overrides: {
  send?: SendFn & ReturnType<typeof vi.fn<SendFn>>;
  upload?: UploadFn & ReturnType<typeof vi.fn<UploadFn>>;
  threadId?: string; contextKey?: string;
  replyTo?: { id: string; label: string } | null;
  onCancelReply?: () => void;
  onSent?: () => void;
  onAccessLost?: (err: unknown) => void;
} = {}) {
  const send = overrides.send ?? vi.fn<SendFn>(async () => ({}));
  const upload = overrides.upload ?? vi.fn<UploadFn>(async () => PART);
  const utils = render(
    <MessageComposer threadId={overrides.threadId ?? 't1'}
      contextKey={overrides.contextKey ?? 'ctx-1'}
      threadTitle="Hanah" send={send} upload={upload}
      replyTo={overrides.replyTo}
      onCancelReply={overrides.onCancelReply}
      onSent={overrides.onSent}
      onAccessLost={overrides.onAccessLost} />);
  const input = screen.getByLabelText('Nhập tin nhắn');
  return { ...utils, send, upload, input };
}

describe('message composer (simulated)', () => {
  it('Enter sends, Shift+Enter does not, draft clears on success', async () => {
    const onSent = vi.fn();
    const { send, input } = renderComposer({ onSent });
    fireEvent.change(input, { target: { value: 'Chào Hanah' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Chào Hanah',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }));
    expect((input as HTMLTextAreaElement).value).toBe('');
  });

  it('send hides until sendable at every width, round, no label', () => {
    const { input } = renderComposer();
    const button = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    // Empty: hidden on mobile and desktop alike (chốt
    // 30/12/2026), disabled, round up-arrow with no text.
    expect(button.className).toContain('hidden');
    expect(button.className).not.toContain('md:inline-flex');
    expect(button.className).toContain('rounded-full');
    expect(button.textContent).toBe('');
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: '  ' } });
    expect(button.className).toContain('hidden');
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Tin mô phỏng' } });
    expect(button.className).toContain('inline-flex');
    expect(button.className).not.toContain('hidden');
    expect(button).toBeEnabled();
    expect(button.className).toContain('min-h-11');
    fireEvent.change(input, { target: { value: '' } });
    expect(button.className).toContain('hidden');
  });

  it('while sending the round send stays visible and disabled', async () => {
    let settle!: () => void;
    const send = vi.fn<SendFn>(
      () => new Promise<unknown>((res) => { settle = () => res({}); }));
    const { input } = renderComposer({ send });
    fireEvent.change(input, { target: { value: 'Đang gửi mô phỏng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    const button = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    await waitFor(() => expect(button).toBeDisabled());
    expect(button.className).toContain('inline-flex');
    expect(button.className).not.toContain('hidden');
    settle();
    await waitFor(() => expect(
      (input as HTMLTextAreaElement).value).toBe(''));
  });

  it('uploading attachment alone shows no send; ready does', async () => {
    let resolveUpload: (part: AssetMessagePart) => void = () => {};
    const upload = vi.fn<UploadFn>(() => new Promise<AssetMessagePart>(
      (resolve) => { resolveUpload = resolve; }));
    const { container } = renderComposer({ upload });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: {
        files: [new File(['%PDF'], 'dac-ta.pdf',
          { type: 'application/pdf' })],
      },
    });
    expect(await screen.findByText('Đang tải lên…')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    expect(button.className).toContain('hidden');
    resolveUpload(PART);
    await waitFor(() => expect(button.className).toContain('inline-flex'));
    expect(button).toBeEnabled();
  });

  it('tapping send keeps textarea focus; no focus steal otherwise', async () => {
    const onSent = vi.fn();
    const { input } = renderComposer({ onSent });
    fireEvent.change(input, { target: { value: 'Giữ bàn phím' } });
    (input as HTMLTextAreaElement).focus();
    const button = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    // mousedown default prevented = no blur, keyboard stays.
    // Touch takes the pointerdown branch: prevented too, so a
    // real tap cannot blur the textarea and close the keyboard.
    expect(fireEvent.mouseDown(button)).toBe(false);
    // jsdom has no PointerEvent constructor carrying pointerType
    // through fireEvent's init dict, so set it on the event.
    const pointerDown = (pointerType: string) => {
      const event = new Event('pointerdown', {
        bubbles: true, cancelable: true,
      });
      Object.defineProperty(event, 'pointerType', {
        value: pointerType,
      });
      return fireEvent(button, event);
    };
    expect(pointerDown('touch')).toBe(false);
    // A non-touch pointerdown is not prevented (mouse uses
    // mousedown; preventing it can suppress the click).
    expect(pointerDown('mouse')).toBe(true);
    fireEvent.click(button);
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(document.activeElement).toBe(input);
    expect((input as HTMLTextAreaElement).value).toBe('');
    // Without textarea focus, pointerdown is left alone.
    (input as HTMLTextAreaElement).blur();
    fireEvent.change(input, { target: { value: 'Lại nhé' } });
    expect(fireEvent.mouseDown(button)).toBe(true);
    expect(document.activeElement).not.toBe(input);
  });

  it('failure keeps the draft; retry reuses the idempotency key', async () => {
    const send = vi.fn<SendFn>()
      .mockRejectedValueOnce(new Error('Mạng chập chờn.'))
      .mockResolvedValueOnce({});
    const { input } = renderComposer({ send });
    fireEvent.change(input, { target: { value: 'Giữ nguyên nội dung' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Mạng chập chờn.');
    expect((input as HTMLTextAreaElement).value)
      .toBe('Giữ nguyên nội dung');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][0].idempotencyKey)
      .toBe(send.mock.calls[0][0].idempotencyKey);
    await waitFor(() =>
      expect((input as HTMLTextAreaElement).value).toBe(''));
  });

  it('editing after a failure mints a fresh idempotency key', async () => {
    const send = vi.fn<SendFn>()
      .mockRejectedValueOnce(new Error('Lỗi mô phỏng.'))
      .mockResolvedValueOnce({});
    const { input } = renderComposer({ send });
    fireEvent.change(input, { target: { value: 'Bản một' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    await screen.findByRole('alert');
    fireEvent.change(input, { target: { value: 'Bản hai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1][0].idempotencyKey)
      .not.toBe(send.mock.calls[0][0].idempotencyKey);
  });

  it('attachment chip uploads, then sends as an asset part', async () => {
    const { send, upload, container } = renderComposer();
    const fileInput = container.querySelector('input[type="file"]')!;
    const file = new File(['%PDF'], 'dac-ta.pdf',
      { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [file] } });
    expect(await screen.findByText('dac-ta.pdf')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Gửi tin nhắn' }))
        .toBeEnabled());
    expect(upload).toHaveBeenCalledWith(file);
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [PART] })));
  });

  it('thread/context change clears draft and attachments', async () => {
    const send = vi.fn<SendFn>(async () => ({}));
    const upload = vi.fn<UploadFn>(async () => PART);
    const { input, container, rerender } = renderComposer({
      send, upload,
    });
    fireEvent.change(input, { target: { value: 'Bản soạn riêng' } });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: {
        files: [new File(['x'], 'a.txt', { type: 'text/plain' })],
      },
    });
    expect(await screen.findByText('a.txt')).toBeInTheDocument();
    rerender(
      <MessageComposer threadId="t2" contextKey="ctx-1"
        threadTitle="Tony" send={send} upload={upload} />);
    expect((screen.getByLabelText('Nhập tin nhắn') as HTMLTextAreaElement)
      .value).toBe('');
    expect(screen.queryByText('a.txt')).not.toBeInTheDocument();
  });

  it('401 on send reports access loss instead of keeping a draft', async () => {
    const onAccessLost = vi.fn();
    const send = vi.fn<SendFn>(async () => {
      throw new ApiError('UNAUTHORIZED', 401, 'Phiên đã hết hạn.');
    });
    const { input } = renderComposer({ send, onAccessLost });
    fireEvent.change(input, { target: { value: 'Tin mô phỏng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    await waitFor(() => expect(onAccessLost).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('conversation footer switch (simulated)', () => {
  const adapter = {
    sendMessage: vi.fn(async () => ({})),
    uploadAttachment: vi.fn(async () => PART),
  } as unknown as ConversationDataAdapter;
  const caps = (canSendMessage: boolean) => ({
    transport: 'human-cookie' as const, canMessages: true,
    canMonitor: true, monitorScope: 'granted' as const,
    activity: true, searchMetadata: false, searchNavigation: false,
    directory: false as const, presence: false as const,
    unread: false, notifications: false, observerManagement: false,
    canSendMessage, canCreateConversation: false,
    readOnly: !canSendMessage,
  });
  const footer = (mode: 'messages' | 'monitor', can: boolean) => (
    <ConversationFooter mode={mode} capabilities={caps(can)}
      adapter={adapter} threadId="t1" contextKey="ctx"
      threadTitle="Hanah" onSent={() => {}}
      onAccessLost={() => {}} />);

  it('Messenger + capability renders the composer', () => {
    render(footer('messages', true));
    expect(screen.getByLabelText('Nhập tin nhắn')).toBeInTheDocument();
    expect(screen.queryByText(/Chỉ xem/)).not.toBeInTheDocument();
  });

  it('Monitor never renders a composer, even with capability', () => {
    render(footer('monitor', true));
    expect(screen.queryByLabelText('Nhập tin nhắn'))
      .not.toBeInTheDocument();
    expect(screen.getByText(/Chỉ xem — Monitor/)).toBeInTheDocument();
  });

  it('Messenger without capability stays read-only (no fake composer)', () => {
    render(footer('messages', false));
    expect(screen.queryByLabelText('Nhập tin nhắn'))
      .not.toBeInTheDocument();
    expect(screen.getByText(/Chỉ xem — chưa gửi tin được/))
      .toBeInTheDocument();
  });
});

describe('composer mobile floating pill (simulated geometry)', () => {
  // jsdom does no layout, so geometry is proven arithmetically
  // from the class formulas here and with real bounding boxes
  // in composer-geometry.browser.test.ts.
  function composerFooter(container: HTMLElement) {
    return container.querySelector('[data-message-composer]')!;
  }

  it('mobile pill floats; desktop pill in flow, 24px margins', () => {
    const { container } = renderComposer();
    const footer = composerFooter(container);
    expect(COMPOSER_MOBILE_POSITION_CLASS).toContain('fixed inset-x-3');
    expect(COMPOSER_MOBILE_POSITION_CLASS).toContain(
      'bottom-[max(calc(12px+env(safe-area-inset-bottom)'
      + '+var(--mobile-menu-height,64px)+8px),'
      + 'calc(var(--keyboard-inset,0px)+8px))]');
    expect(footer.className).toContain('fixed');
    expect(footer.className).toContain('md:static');
    // Footer transparent at every width: no top border, no
    // solid desktop background; desktop pill spans the full
    // width minus 24px margins (md:px-6, pb-5).
    expect(footer.className).not.toContain('border-t');
    expect(footer.className).not.toContain('md:bg-');
    expect(footer.className).toContain('md:px-6');
    expect(footer.className).toContain('md:pb-5');
    const pill = container.querySelector('[data-composer-pill]')!;
    expect(pill.className).toContain('bg-[var(--bg-surface-translucent)]');
    expect(pill.className).toContain('backdrop-blur-[16px]');
    expect(pill.className).toContain('rounded-[var(--radius-pill)]');
    expect(pill.className).not.toContain('md:rounded-none');
    expect(pill.className).toContain('border-[var(--border-default)]');
    expect(pill.className).toContain('md:shadow-[var(--shadow-sm)]');
    expect(pill.className).toContain('md:bg-[var(--bg-surface)]');
    expect(pill.className).toContain(
      'focus-within:border-[var(--border-focus)]');
    // Attach is a single + (no paperclip), and there is no mic.
    const attach = screen.getByRole('button', { name: 'Đính kèm tệp' });
    expect(attach.querySelectorAll('svg')).toHaveLength(1);
    expect(attach.className).toContain('min-h-11');
    expect(attach.className).not.toContain('md:min-h-10');
    expect(screen.queryByRole('button', { name: /mic|giọng nói/i }))
      .not.toBeInTheDocument();
    // Textarea borderless; Enter hint is sr-only + describedby.
    const input = screen.getByLabelText('Nhập tin nhắn');
    expect(input.className).toContain('border-0');
    expect(input.className).not.toContain('md:border');
    expect(input.getAttribute('aria-describedby'))
      .toBe('message-composer-hint');
    const hint = container.querySelector('#message-composer-hint')!;
    expect(hint.className).toContain('sr-only');
    expect(hint.textContent).toContain('Enter để gửi');
    // Timeline end padding follows the measured composer
    // height over the menu stack; desktop keeps pb-5.
    expect(COMPOSER_TIMELINE_END_PADDING_CLASS).toContain(
      'var(--composer-height,52px)');
    expect(COMPOSER_TIMELINE_END_PADDING_CLASS).toContain('md:pb-5');
  });

  it('pill bottom sits 8px above the menu at 360/375/390px', () => {
    const match = COMPOSER_MOBILE_POSITION_CLASS.match(
      /bottom-\[max\(calc\((\d+)px\+env\(safe-area-inset-bottom\)\+var\(--mobile-menu-height,(\d+)px\)\+(\d+)px\),calc\(var\(--keyboard-inset,0px\)\+(\d+)px\)\)\]/);
    expect(match).not.toBeNull();
    const [, insetPx, fallbackPx, gapPx, keyboardGapPx] =
      match!.map(Number);
    expect(insetPx).toBe(12);
    expect(fallbackPx).toBe(64);
    expect(gapPx).toBe(8);
    expect(keyboardGapPx).toBe(8);
    for (const width of [360, 375, 390]) {
      expect(width - 24).toBeGreaterThan(0); // inset-x-3 both sides
      for (const menuHeight of [64, 96]) {
        for (const safeArea of [0, 34]) {
          // Keyboard closed: pill bottom edge is exactly 8px
          // above the menu pill top, no overlap, no excess gap.
          const pillBottomFromBottom =
            insetPx + safeArea + menuHeight + gapPx;
          const menuTopFromBottom = insetPx + safeArea + menuHeight;
          expect(pillBottomFromBottom - menuTopFromBottom).toBe(8);
          // Keyboard open (300px covered): pill sits 8px above
          // the keyboard, menu covered below it.
          const keyboardInset = 300;
          const withKeyboard = Math.max(
            pillBottomFromBottom, keyboardInset + keyboardGapPx);
          expect(withKeyboard).toBe(keyboardInset + 8);
        }
      }
    }
  });

  it('tall composer (reply + attachment + error) keeps 44px targets', async () => {
    const send = vi.fn<SendFn>(async () => {
      throw new Error('Mạng chập chờn.');
    });
    const onCancelReply = vi.fn();
    const { container, input } = renderComposer({
      send,
      replyTo: { id: 'm1', label: 'Tin gốc mô phỏng' },
      onCancelReply,
    });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: {
        files: [new File(['%PDF'], 'dac-ta.pdf',
          { type: 'application/pdf' })],
      },
    });
    expect(await screen.findByText('dac-ta.pdf')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Tin kèm tệp mô phỏng' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Mạng chập chờn.');
    expect(screen.getByText(/Trả lời: Tin gốc mô phỏng/))
      .toBeInTheDocument();
    // Cards float above the pill (footer gap-2 = 8px stack),
    // rounded-24 at every width, no desktop reset.
    expect(composerFooter(container).className).toContain('gap-2');
    const replyCard = screen.getByText(/Trả lời: Tin gốc mô phỏng/)
      .closest('div')!;
    expect(replyCard.className)
      .toContain('rounded-[var(--radius-2xl)]');
    expect(replyCard.className).not.toContain('md:rounded-');
    expect(replyCard.className).not.toContain('md:border-0');
    for (const name of [
      'Huỷ trả lời', 'Gỡ tệp dac-ta.pdf', 'Thử lại',
      'Đính kèm tệp', 'Gửi tin nhắn',
    ]) {
      const button = screen.getByRole('button', { name });
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('min-w-11');
    }
    expect(input.className).toContain('min-h-11');
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ trả lời' }));
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });
});
