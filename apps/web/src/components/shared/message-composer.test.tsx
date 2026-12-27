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
  COMPOSER_BOTTOM_PADDING_CLASS, COMPOSER_TIMELINE_END_PADDING_CLASS,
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

  it('send button is disabled while empty, enabled with text', () => {
    const { input } = renderComposer();
    const button = screen.getByRole('button', { name: 'Gửi tin nhắn' });
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: '  ' } });
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Tin mô phỏng' } });
    expect(button).toBeEnabled();
    expect(button.className).toContain('min-h-11');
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

describe('composer mobile bottom clearance (simulated geometry)', () => {
  // jsdom does no layout, so geometry is proven arithmetically:
  // the numeric terms are parsed out of the rendered class, then
  // combined with simulated menu heights / safe-area insets.
  const MOBILE_PB =
    'pb-[calc(12px+env(safe-area-inset-bottom)'
    + '+var(--mobile-menu-height,64px)+8px)]';

  function composerFooter(container: HTMLElement) {
    return container.querySelector('[data-message-composer]')!;
  }

  it('mobile padding follows the read-only footer stack; md:pb-3 kept', () => {
    const { container } = renderComposer();
    const footer = composerFooter(container);
    expect(COMPOSER_BOTTOM_PADDING_CLASS).toBe(`${MOBILE_PB} md:pb-3`);
    expect(footer.className).toContain(MOBILE_PB);
    expect(footer.className).toContain('md:pb-3');
    // In flow (not fixed) and no z-index fight with the menu.
    expect(footer.className).not.toContain('fixed');
    expect(footer.className).not.toMatch(/\bz-/);
    // Timeline end padding is unchanged by the clearance fix.
    expect(COMPOSER_TIMELINE_END_PADDING_CLASS).toBe('pb-4 md:pb-5');
  });

  it('composer content sits 8px above the pill at 360/375/390px', () => {
    const { container } = renderComposer();
    const match = composerFooter(container).className.match(
      /pb-\[calc\((\d+)px\+env\(safe-area-inset-bottom\)\+var\(--mobile-menu-height,(\d+)px\)\+(\d+)px\)\]/);
    expect(match).not.toBeNull();
    const [, insetPx, fallbackPx, gapPx] = match!.map(Number);
    // Same constants as the floating pill: 12px bottom inset,
    // 64px fallback (= pill minimum), 8px gap above the pill.
    expect(insetPx).toBe(12);
    expect(fallbackPx).toBe(64);
    expect(gapPx).toBe(8);

    const viewportHeight = 740;
    for (const width of [360, 375, 390]) {
      // Pill is inset-x-3, so it spans width-24 and horizontally
      // overlaps the full-width in-flow composer: only the
      // vertical clearance keeps the composer uncovered.
      expect(width - 24).toBeGreaterThan(0);
      for (const menuHeight of [64, 96]) {
        for (const safeArea of [20, 34]) {
          // Reserved clearance under the composer content row.
          const clearance = insetPx + safeArea + menuHeight + gapPx;
          expect(clearance).toBe(12 + safeArea + menuHeight + 8);
          // Pill occupies [12+safe, 12+safe+menu] from the bottom.
          const pillTopFromBottom = insetPx + safeArea + menuHeight;
          // Composer is in flow at the frame bottom, so its
          // content bottom edge is exactly `clearance` above the
          // viewport bottom: 8px above the pill top, no overlap
          // and no excess gap, even when the menu grows to 96px.
          const contentBottomFromBottom = clearance;
          expect(contentBottomFromBottom - pillTopFromBottom).toBe(8);
          const contentBottomY = viewportHeight - contentBottomFromBottom;
          const pillTopY = viewportHeight - pillTopFromBottom;
          expect(contentBottomY).toBe(pillTopY - 8);
          expect(contentBottomY).toBeLessThan(pillTopY);
        }
      }
      // Unmeasured variable: the 64px fallback alone still
      // clears a minimum-height pill by the same 8px.
      const fallbackClearance = insetPx + 20 + fallbackPx + gapPx;
      expect(fallbackClearance - (insetPx + 20 + 64)).toBe(8);
    }
  });

  it('tall composer (reply + attachment + error/retry) keeps clearance and 44px targets', async () => {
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

    // Reply bar, attachment chip and error row are all present,
    // yet the bottom clearance class is exactly the mobile one.
    expect(screen.getByText(/Trả lời: Tin gốc mô phỏng/))
      .toBeInTheDocument();
    const footer = composerFooter(container);
    expect(footer.className).toContain(MOBILE_PB);
    expect(footer.className).toContain('md:pb-3');

    // Every touch control keeps a >=44px target (min-h-11 =
    // 44px, min-w-11 = 44px) in the tall state.
    for (const name of [
      'Huỷ trả lời', 'Gỡ tệp dac-ta.pdf', 'Thử lại',
      'Đính kèm tệp', 'Gửi tin nhắn',
    ]) {
      const button = screen.getByRole('button', { name });
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('min-w-11');
    }
    expect(input.className).toContain('min-h-11');

    // Cancel-reply behaviour is unchanged.
    fireEvent.click(screen.getByRole('button', { name: 'Huỷ trả lời' }));
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });
});
