import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AllowlistPage } from './AllowlistPage';
import { MockRelayApiClient } from '@/test/mock-api-client';

describe('AllowlistPage', () => {
  it('lists rows and states the default-open semantics (ADR-0009)', async () => {
    const client = new MockRelayApiClient();
    render(<AllowlistPage client={client} />);
    expect(await screen.findByText('Default-open (ADR-0009)')).toBeInTheDocument();
    const table = await screen.findByRole('table');
    expect(within(table).getByText('muse-hanah')).toBeInTheDocument();
    expect(within(table).getByText('muse-peter')).toBeInTheDocument();
  });

  it('filters rows by sender', async () => {
    const client = new MockRelayApiClient();
    render(<AllowlistPage client={client} />);
    const table = await screen.findByRole('table');
    await waitFor(() =>
      expect(within(table).getByText('muse-peter')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('Filter by sender'), {
      target: { value: '3f8a2c1e-0000-4000-8000-000000000002' },
    });
    await waitFor(() =>
      expect(
        screen.getByText(/No allowlist rows/),
      ).toBeInTheDocument(),
    );
    expect(
      client.calls.some((c) =>
        c.startsWith('listAllowlist:3f8a2c1e-0000-4000-8000-000000000002'),
      ),
    ).toBe(true);
  });

  it('adds a row and requires confirmation before removing it', async () => {
    const client = new MockRelayApiClient();
    client.allowlist = [];
    render(<AllowlistPage client={client} />);
    expect(await screen.findByText(/No allowlist rows/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
    await waitFor(() =>
      expect(client.calls).toContain('addAllowlist'),
    );
    const table = await screen.findByRole('table');
    expect(within(table).getByText('muse-peter')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(
      await screen.findByText('Remove allowlist row?'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/becomes default-open again/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove row' }));
    await waitFor(() =>
      expect(screen.getByText(/No allowlist rows/)).toBeInTheDocument(),
    );
    expect(client.calls).toContain('removeAllowlist');
  });
});
