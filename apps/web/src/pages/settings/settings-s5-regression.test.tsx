/**
 * Settings visual S5 acceptance regressions (PR #88 review):
 * a 64-character allowlist handle must wrap inside narrow
 * (390/500px) viewports instead of overflowing, and a mobile
 * Audit card must show the full raw actor so it can be copied
 * for exact-match filtering. jsdom cannot lay out, so the
 * wrapping behaviour is pinned at class level.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  SettingsAllowlistEntry, SettingsAuditEntry,
} from '@/lib/identity-api';
import { AllowlistEntries } from './AllowlistEntries';
import { AuditResults } from './AuditResults';

describe('S5 acceptance regressions', () => {
  it('64-character allowlist handle wraps anywhere, no keep-all', () => {
    const senderHandle = 'a'.repeat(64);
    const entry: SettingsAllowlistEntry = {
      id: 'entry-1', senderAgentId: 'agent-1', senderHandle,
      recipientAgentId: 'agent-2', recipientHandle: 'muse-hanah',
      senderEntryCount: 1, isLastForSender: false,
      createdAt: '2026-12-25T00:00:00Z',
    };
    render(
      <AllowlistEntries
        entries={[entry]} total={1} busy={false}
        onRemove={vi.fn()} onLoadMore={vi.fn()}
      />,
    );
    const line = screen.getByText(
      (content) => content.includes(senderHandle));
    expect(line.className).toContain('[overflow-wrap:anywhere]');
    expect(line.className).toContain('min-w-0');
    expect(line.className).not.toContain('word-break:keep-all');
  });

  it('mobile Audit card shows the full raw actor copyable', () => {
    const actor = 'human:12345678-1234-1234-1234-123456789abc';
    const rows: SettingsAuditEntry[] = [
      {
        id: 'audit-1', createdAt: '2026-12-25T01:00:00Z',
        actor, action: 'message.send',
        targetType: 'thread', targetId: 'thread-1',
      },
      {
        id: 'audit-2', createdAt: '2026-12-25T01:01:00Z',
        actor: 'muse-hanah', action: 'message.send',
        targetType: 'thread', targetId: 'thread-1',
      },
    ];
    const { container } = render(
      <AuditResults
        rows={rows} loadedCount={2} total={2} busy={false}
        onLoadMore={vi.fn()}
      />,
    );
    const mobile = container.querySelector('ul');
    expect(mobile).not.toBeNull();
    const raw = within(mobile!).getByText(actor);
    expect(raw.textContent).toBe(actor);
    expect(raw.className).toContain('break-all');
    expect(within(mobile!).getByText('Người dùng · 12345678'))
      .toBeInTheDocument();
    // An agent actor is already its own raw headline, so the
    // card must not duplicate it as a secondary line.
    expect(within(mobile!).getAllByText('muse-hanah'))
      .toHaveLength(1);
  });
});
