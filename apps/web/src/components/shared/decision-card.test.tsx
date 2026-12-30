/**
 * Decision card + hook + message-parts integration
 * (simulated data only). Covers every card state, retry
 * idempotency, unauthorized reason, fallback suppression,
 * no raw JSON, long text / many options and focus handling.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import type { DecisionMessageDto } from '@/lib/decision-api';
import {
  decisionChromeForMessage, MessageParts, type MessagePartsProps,
} from './message-parts';
import { MessageBubble } from './conversation';

const requestData = {
  kind: 'decision_request', schema_version: 1,
  decision_id: 'dec-1', question: 'Chọn hướng nào?',
  context: 'Bối cảnh mô phỏng để kiểm tra thẻ.',
  options: [
    { id: 'a', label: 'Phương án A', description: 'Nhanh hơn' },
    { id: 'b', label: 'Phương án B', description: 'Chắc hơn' },
  ],
  deciders: [{ kind: 'human', id: 'u1', display_name: 'Anh Trần' }],
  expires_at: '2027-01-04T00:00:00.000Z',
};
const fallbackText = 'Chọn hướng nào?\n1. Phương án A\n2. Phương án B';

function cardMessage(
  decision: Record<string, unknown> | undefined,
  data: unknown = requestData,
): DecisionMessageDto {
  return {
    id: 'm1', threadId: 't1',
    parts: [
      { type: 'text', text: fallbackText },
      { type: 'data', data },
    ],
    decision,
  } as DecisionMessageDto;
}

const pending = {
  decision_id: 'dec-1', status: 'pending', can_resolve: true,
  expires_at: requestData.expires_at,
};

function renderParts(
  message: DecisionMessageDto,
  extra: Partial<MessagePartsProps> = {},
) {
  return render(
    <MessageParts threadId="t1" message={message}
      onDownload={vi.fn(async () => new Blob(['x']))}
      resolveDecision={vi.fn(async () => ({}))}
      cancelDecision={vi.fn(async () => ({}))}
      {...extra} />);
}

describe('decision card states', () => {
  it('pending: card replaces fallback, click sends then resolves', async () => {
    let settle!: (value: unknown) => void;
    const resolveDecision = vi.fn(
      () => new Promise((res) => { settle = res; }));
    const onDecisionChanged = vi.fn();
    renderParts(cardMessage(pending),
      { resolveDecision, onDecisionChanged });
    expect(screen.getByText('Chọn hướng nào?')).toBeInTheDocument();
    // Compact card: no label, deadline or decider chrome.
    expect(screen.queryByText('Quyết định')).not.toBeInTheDocument();
    expect(screen.queryByText(/Hạn trả lời/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Người quyết định/))
      .not.toBeInTheDocument();
    // Fallback numbered list is not duplicated under the card.
    expect(screen.queryByText(/1\. Phương án A/)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('decision_request');
    const optionA = screen.getByRole('button', { name: 'Phương án A' });
    expect(optionA.className).toContain('min-h-11');
    optionA.focus();
    expect(optionA).toHaveFocus();
    fireEvent.click(optionA);
    await waitFor(() => expect(document.querySelector(
      '[data-decision-phase="sending"]')).not.toBeNull());
    expect(screen.getByRole('button', { name: 'Phương án B' }))
      .toBeDisabled();
    expect(resolveDecision).toHaveBeenCalledWith(
      't1', 'dec-1', 'a', expect.any(String));
    settle({
      decision_id: 'dec-1', status: 'resolved', can_resolve: false,
      selected_option_id: 'a',
      resolved_by: { kind: 'human', id: 'u1', display_name: 'Anh Trần' },
      resolved_at: '2026-12-28T08:00:00.000Z',
    });
    // Outcome is screen-reader text; visually the chosen option
    // is emphasised and the rest fade, with no result line.
    const summary = await screen.findByText(/Đã chọn: Phương án A/);
    expect(summary.className).toContain('sr-only');
    expect(screen.queryByText('Đã chốt')).not.toBeInTheDocument();
    expect(screen.queryByText(/Anh Trần/)).not.toBeInTheDocument();
    const chosen = screen.getByRole(
      'button', { name: 'Phương án A (đã chọn)' });
    expect(chosen).toBeDisabled();
    expect(chosen.className).toContain('border-solid');
    expect(screen.getByRole('button', { name: 'Phương án B' })
      .className).toContain('border-dashed');
    // Focus lands on the card, not <body>, after settling.
    await waitFor(() => expect(document.querySelector(
      '[data-decision-card]')).toHaveFocus());
    expect(onDecisionChanged).toHaveBeenCalled();
  });

  it('unauthorized: visible card, disabled options, short reason', () => {
    renderParts(cardMessage({ ...pending, can_resolve: false }));
    expect(screen.getByRole('button', { name: 'Phương án A' }))
      .toBeDisabled();
    expect(screen.getByText(
      'Bạn không thuộc nhóm được quyết định của thẻ này.'))
      .toBeInTheDocument();
  });

  it('no server state: authority is not inferred from deciders', () => {
    renderParts(cardMessage(undefined));
    expect(screen.getByRole('button', { name: 'Phương án A' }))
      .toBeDisabled();
    expect(screen.getByText(/Chưa xác nhận được quyền chọn/))
      .toBeInTheDocument();
  });

  it.each([
    ['resolved', {
      ...pending, status: 'resolved', can_resolve: false,
      selected_option_id: 'b', resolved_by: 'u1',
      resolved_at: '2026-12-28T08:00:00.000Z',
    }, /Đã chọn: Phương án B/],
    ['expired', { ...pending, status: 'expired', can_resolve: false },
      'Đã hết hạn'],
    ['cancelled', { ...pending, status: 'cancelled', can_resolve: false },
      'Đã hủy'],
  ])('%s state disables every option', (_name, decision, text) => {
    renderParts(cardMessage(decision));
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/Hạn trả lời/)).not.toBeInTheDocument();
    for (const label of ['Phương án A', 'Phương án B']) {
      expect(screen.getByRole('button', {
        name: new RegExp(label),
      })).toBeDisabled();
    }
    expect(screen.queryByText(/không thuộc nhóm/)).not.toBeInTheDocument();
  });

  it('error keeps the option and retry reuses the idempotency key', async () => {
    const resolveDecision = vi.fn()
      .mockRejectedValueOnce(
        new ApiError('NETWORK_ERROR', 0, 'offline'))
      .mockResolvedValueOnce({});
    renderParts(cardMessage(pending), { resolveDecision });
    fireEvent.click(screen.getByRole('button', { name: 'Phương án B' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Chưa gửi được lựa chọn');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText(/Đã chọn: Phương án B/))
      .toBeInTheDocument();
    expect(resolveDecision).toHaveBeenCalledTimes(2);
    const firstKey = resolveDecision.mock.calls[0][3];
    expect(firstKey).toBeTruthy();
    expect(resolveDecision.mock.calls[1][3]).toBe(firstKey);
    expect(resolveDecision.mock.calls[1][2]).toBe('b');
  });

  it('terminal server errors settle the card and refresh', async () => {
    const resolveDecision = vi.fn(async () => {
      throw new ApiError('decision_expired' as never, 409, 'expired');
    });
    const onDecisionChanged = vi.fn();
    renderParts(cardMessage(pending),
      { resolveDecision, onDecisionChanged });
    fireEvent.click(screen.getByRole('button', { name: 'Phương án A' }));
    expect(await screen.findByText('Đã hết hạn')).toBeInTheDocument();
    expect(onDecisionChanged).toHaveBeenCalled();
  });

  it('forbidden on write becomes the unauthorized reason', async () => {
    const resolveDecision = vi.fn(async () => {
      throw new ApiError('decision_forbidden' as never, 403, 'no');
    });
    renderParts(cardMessage(pending), { resolveDecision });
    fireEvent.click(screen.getByRole('button', { name: 'Phương án A' }));
    expect(await screen.findByText(
      'Bạn không còn quyền quyết định thẻ này.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Phương án A' }))
      .toBeDisabled();
  });

  it('cancel button only with server can_cancel, then cancelled', async () => {
    const cancelDecision = vi.fn(async () => ({}));
    const { rerender } = renderParts(cardMessage(pending),
      { cancelDecision });
    expect(screen.queryByRole('button', { name: 'Hủy thẻ quyết định' }))
      .not.toBeInTheDocument();
    rerender(
      <MessageParts threadId="t1"
        message={cardMessage({ ...pending, can_cancel: true })}
        onDownload={vi.fn(async () => new Blob(['x']))}
        resolveDecision={vi.fn(async () => ({}))}
        cancelDecision={cancelDecision} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Hủy thẻ quyết định' }));
    expect(await screen.findByText('Đã hủy')).toBeInTheDocument();
    expect(cancelDecision).toHaveBeenCalledWith('t1', 'dec-1');
  });

  it('a stale pending refresh never un-resolves the card', async () => {
    const resolveDecision = vi.fn(async () => ({}));
    const { rerender } = renderParts(cardMessage(pending),
      { resolveDecision });
    fireEvent.click(screen.getByRole('button', { name: 'Phương án A' }));
    expect(await screen.findByText(/Đã chọn: Phương án A/))
      .toBeInTheDocument();
    rerender(
      <MessageParts threadId="t1" message={cardMessage(pending)}
        onDownload={vi.fn(async () => new Blob(['x']))}
        resolveDecision={resolveDecision} />);
    expect(screen.getByRole(
      'button', { name: 'Phương án A (đã chọn)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Phương án B' }))
      .toBeDisabled();
  });

  it('long text and eight options stack without raw JSON', () => {
    const long = 'Từ-rất-dài-không-có-khoảng-trắng-'.repeat(6);
    renderParts(cardMessage(pending, {
      ...requestData,
      question: `Câu hỏi dài ${long} nên chọn thế nào cho đúng?`,
      context: `Bối cảnh ${long} `.repeat(4),
      options: Array.from({ length: 8 }, (_, i) => ({
        id: `o${i}`,
        label: `Phương án ${i + 1} ${long}`,
        description: `Mô tả chi tiết ${long}`,
      })),
    }));
    expect(screen.getAllByRole('button')).toHaveLength(8);
    for (const button of screen.getAllByRole('button')) {
      expect(button.className).toContain('min-h-11');
      expect(button.className).toContain('w-full');
    }
    expect(document.body.textContent).not.toContain('"kind"');
  });
});

describe('message parts around the card', () => {
  it('free text renders unchanged and closes nothing', () => {
    renderParts({
      id: 'm2', threadId: 't1',
      parts: [{ type: 'text', text: 'A' }],
    } as DecisionMessageDto);
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Phương án A' }))
      .not.toBeInTheDocument();
  });

  it('unsupported card shows fallback text, never JSON', () => {
    renderParts(cardMessage(pending,
      { ...requestData, schema_version: 99 }));
    expect(screen.getByText(/1\. Phương án A/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('schema_version');
  });

  it('legacy decision_choice_test data is not a card', () => {
    renderParts(cardMessage(undefined, {
      kind: 'decision_choice_test', question: 'A hay B?',
    }));
    expect(screen.getByText(/1\. Phương án A/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Phương án A' }))
      .not.toBeInTheDocument();
  });

  it('decision_response renders a notice, not JSON or fallback', () => {
    renderParts({
      id: 'm3', threadId: 't1',
      parts: [
        { type: 'text', text: 'Selected: Phương án A' },
        {
          type: 'data',
          data: {
            kind: 'decision_response', schema_version: 1,
            decision_id: 'dec-1', option_id: 'opt_9f3k_x7q2',
            resolved_by: 'Anh Trần',
            resolved_at: '2026-12-28T08:00:00.000Z',
          },
        },
      ],
    } as DecisionMessageDto);
    // Opaque option code never shows; the readable label does,
    // and screen readers get the full outcome context.
    const notice = document.querySelector('[data-decision-response]');
    expect(notice?.textContent).toBe('Phương án A');
    expect(document.body.textContent).not.toContain('opt_9f3k_x7q2');
    expect(screen.getByRole('status', {
      name: 'Đã chọn: Phương án A, người chọn: Anh Trần',
    })).toBeInTheDocument();
    expect(screen.queryByText('Selected: Phương án A'))
      .not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('decision_response');
  });

  it('unknown data without fallback shows a plain notice', () => {
    renderParts({
      id: 'm4', threadId: 't1',
      parts: [{ type: 'data', data: { kind: 'other', value: 1 } }],
    } as unknown as DecisionMessageDto);
    expect(screen.getByText(/không hiển thị trực tiếp được/))
      .toBeInTheDocument();
    expect(document.body.textContent).not.toContain('"value"');
  });
});

describe('plain-desktop chrome (chốt 30/12/2026)', () => {
  const responseMessage = {
    id: 'm3', threadId: 't1',
    parts: [
      { type: 'text', text: 'Selected: Phương án A' },
      { type: 'data', data: {
        kind: 'decision_response', schema_version: 1,
        decision_id: 'dec-1', option_id: 'a',
        resolved_by: 'Anh Trần',
        resolved_at: '2026-12-28T08:00:00.000Z',
      } },
    ],
  } as DecisionMessageDto;

  it('valid request/response are plain; malformed keeps bubble', () => {
    expect(decisionChromeForMessage(cardMessage(pending)))
      .toBe('plain-desktop');
    expect(decisionChromeForMessage(responseMessage))
      .toBe('plain-desktop');
    expect(decisionChromeForMessage(cardMessage(pending,
      { ...requestData, schema_version: 99 }))).toBe('bubble');
    expect(decisionChromeForMessage({
      id: 'm2', threadId: 't1',
      parts: [{ type: 'text', text: 'A' }],
    } as DecisionMessageDto)).toBe('bubble');
  });

  it('desktop: no avatar/name/bg/time shown, name+time sr-only', () => {
    const { container } = render(
      <MessageBubble chrome="plain-desktop" sender="Hanah"
        time="10:40" side="left">
        <span>Thẻ mô phỏng</span>
      </MessageBubble>);
    const article = container.querySelector('article')!;
    expect(article.getAttribute('data-message-chrome'))
      .toBe('plain-desktop');
    expect(article.className).toContain('md:max-w-[560px]');
    const avatar = container.querySelector('[data-avatar-size]')!;
    expect(avatar.className).toContain('md:hidden');
    // Desktop name row: accessible but not displayed.
    const nameRow = screen.getAllByText('Hanah')
      .map((el) => el.closest('span[class]')?.parentElement)
      .find((el) => el?.className.includes('md:sr-only'));
    expect(nameRow).toBeTruthy();
    // Bubble surface removed from md, kept below md.
    const surface = screen.getByText('Thẻ mô phỏng')
      .closest('div[class*="rounded"]')!;
    expect(surface.className).toContain('md:bg-transparent');
    expect(surface.className).toContain('md:px-0');
    expect(surface.className)
      .toContain('bg-[var(--message-incoming)]');
    // Time: mobile inside bubble, desktop row sr-only.
    const times = container.querySelectorAll('time');
    expect(times).toHaveLength(2);
    expect([...times].some((t) => t.className.includes('md:hidden')))
      .toBe(true);
    expect([...times].some((t) =>
      t.closest('span')?.className.includes('md:sr-only'))).toBe(true);
  });

  it('Monitor disposition stays visible, time sr-only from md', () => {
    const { container } = render(
      <MessageBubble chrome="plain-desktop" sender="Hanah"
        time="10:40" side="left"
        meta={<span data-disposition-label>Đã chuyển tới Peter</span>}>
        <span>Thẻ mô phỏng</span>
      </MessageBubble>);
    const label = screen.getByText('Đã chuyển tới Peter');
    expect(label.closest('span[class]')?.className ?? '')
      .not.toContain('sr-only');
    const time = container.querySelector('time')!;
    expect(time.className).toContain('md:sr-only');
  });

  it('ordinary bubble chrome is unchanged on desktop', () => {
    const { container } = render(
      <MessageBubble sender="Peter" time="10:40" side="left">
        Xin chào
      </MessageBubble>);
    const article = container.querySelector('article')!;
    expect(article.getAttribute('data-message-chrome')).toBe('bubble');
    expect(article.className).toContain('md:max-w-[78%]');
    expect(container.querySelector('[data-avatar-size]')!.className)
      .not.toContain('md:hidden');
  });
});
