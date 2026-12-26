import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DispositionLabels } from './disposition-labels';
import { MessageBubble } from './conversation';

const members = [
  {
    agentId: 'a-ethan', agentHandle: 'muse-ethan',
    agentDisplayName: 'Ethan',
  },
  {
    agentId: 'a-tony', agentHandle: 'muse-tony',
    agentDisplayName: 'Tony',
  },
];
const disposition = {
  messageId: 'm1', recipientAgentId: 'a-tony',
  recipientHandle: 'muse-tony', recipientDisplayName: 'Tony',
  disposition: 'quarantined' as const,
  reasonCode: 'untrusted_sender' as const,
  recordedAt: '2026-12-26T09:10:00Z', duplicate: false,
};

describe('disposition label (Owner wording 2026-12-26)', () => {
  it('short label beside the time, full sentence in tooltip', async () => {
    render(
      <MessageBubble sender="Ethan" time="16:10" side="left"
        meta={(
          <DispositionLabels dispositions={[disposition]}
            senderName="Ethan" members={members} />
        )}>
        Giao việc này nhé
      </MessageBubble>,
    );
    const label = screen.getByRole('button', {
      name: 'Không được Tony xử lý — xem lý do',
    });
    // `16:10 · Không được Tony xử lý`, real names, no @handle.
    expect(label.closest('[data-disposition-label]')?.parentElement?.textContent)
      .toBe('16:10 · Không được Tony xử lý');
    expect(screen.queryByText(/@muse-tony/)).toBeNull();
    expect(label.className).toContain('coarse-touch-target');
    expect(label.className).toContain('min-h-11');
    expect(label.className).toContain('min-w-11');
    fireEvent.mouseEnter(label);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Tony không xử lý tin này vì Ethan và Tony chưa được '
      + 'kết nối quyền giao việc.');
  });

  it('falls back to the member label, then @handle only', () => {
    const { rerender } = render(
      <DispositionLabels
        dispositions={[{ ...disposition, recipientDisplayName: null }]}
        senderName="Ethan" members={members} />,
    );
    expect(screen.getByRole('button', {
      name: 'Không được Tony xử lý — xem lý do',
    })).toBeTruthy();
    rerender(
      <DispositionLabels
        dispositions={[{ ...disposition, recipientDisplayName: null }]}
        senderName="Ethan" members={[]} />,
    );
    expect(screen.getByRole('button', {
      name: 'Không được @muse-tony xử lý — xem lý do',
    })).toBeTruthy();
  });

  it('renders nothing without dispositions', () => {
    const { container } = render(
      <DispositionLabels dispositions={[]}
        senderName="Ethan" members={members} />,
    );
    expect(container.textContent).toBe('');
  });
});
