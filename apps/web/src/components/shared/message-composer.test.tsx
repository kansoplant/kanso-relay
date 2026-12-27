/**
 * Composer behaviour on simulated data only: Enter/Shift+Enter,
 * sending/error/retry with a stable idempotency key, attachment
 * chips, draft clearing on thread/context change, and the
 * footer switch (Monitor / no capability = read-only, no fake
 * composer).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MessageComposer } from './message-composer';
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
  onSent?: () => void;
  onAccessLost?: (err: unknown) => void;
} = {}) {
  const send = overrides.send ?? vi.fn<SendFn>(async () => ({}));
  const upload = overrides.upload ?? vi.fn<UploadFn>(async () => PART);
  const utils = render(
    <MessageComposer threadId={overrides.threadId ?? 't1'}
      contextKey={overrides.contextKey ?? 'ctx-1'}
      threadTitle="Hanah" send={send} upload={upload}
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
