import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TokensPage } from './TokensPage';
import { MockRelayApiClient, mockToken } from '@/test/mock-api-client';

// Clipboard is unavailable in jsdom; the banner falls back to a
// selectable textarea, so stub execCommand to keep copy working.
document.execCommand = vi.fn(() => true) as unknown as typeof document.execCommand;

describe('TokensPage', () => {
  it('lists token metadata with prefix only, never a hash or old plaintext', async () => {
    const client = new MockRelayApiClient();
    render(<TokensPage client={client} />);
    expect(await screen.findByText('kr_9f2c')).toBeInTheDocument();
    // 'messaging' also appears as a scope <option>; the table cell is one of them.
    expect(screen.getAllByText('messaging').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('active')).toBeInTheDocument();
    // No full token value is rendered anywhere on the list view.
    expect(screen.queryByText(/MOCK-ONE-TIME-TOKEN/)).not.toBeInTheDocument();
  });

  it('issues a token and shows the plaintext exactly once with a one-time warning', async () => {
    const client = new MockRelayApiClient();
    render(<TokensPage client={client} />);
    await screen.findByText('kr_9f2c');
    fireEvent.click(screen.getByRole('button', { name: 'Issue token' }));
    expect(
      await screen.findByText(/Save this token now/),
    ).toBeInTheDocument();
    expect(screen.getByText('MOCK-ONE-TIME-TOKEN')).toBeInTheDocument();
    // Dismissing removes the plaintext from the page entirely.
    fireEvent.click(
      screen.getByRole('button', { name: /I saved it — hide token/ }),
    );
    expect(screen.queryByText('MOCK-ONE-TIME-TOKEN')).not.toBeInTheDocument();
  });

  it('requires confirmation before revoking and marks the token revoked', async () => {
    const client = new MockRelayApiClient();
    render(<TokensPage client={client} />);
    await screen.findByText('kr_9f2c');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Revoke token?')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Revoke token' }),
    );
    await waitFor(() =>
      expect(screen.getByText('revoked')).toBeInTheDocument(),
    );
    expect(
      client.calls.some((c) => c.startsWith('revokeToken:')),
    ).toBe(true);
  });

  it('requires confirmation before rotating and shows the new token once', async () => {
    const client = new MockRelayApiClient();
    render(<TokensPage client={client} />);
    await screen.findByText('kr_9f2c');
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    expect(await screen.findByText('Rotate token?')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Rotate token' }),
    );
    expect(
      await screen.findByText(/The previous token has been revoked/),
    ).toBeInTheDocument();
    expect(screen.getByText('MOCK-ONE-TIME-TOKEN')).toBeInTheDocument();
    expect(
      client.calls.some((c) => c.startsWith('rotateToken:')),
    ).toBe(true);
  });

  it('disables Rotate on a revoked token and shows its status', async () => {
    const client = new MockRelayApiClient();
    client.tokens = [
      mockToken({
        revokedAt: '2026-12-08T09:00:00.000Z',
      }),
    ];
    render(<TokensPage client={client} />);
    await screen.findByText('kr_9f2c');
    expect(screen.getByText('revoked')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rotate' })).toBeDisabled();
  });
});
