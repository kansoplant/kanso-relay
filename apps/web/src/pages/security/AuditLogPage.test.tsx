import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AuditLogPage } from './AuditLogPage';
import { MockRelayApiClient } from '@/test/mock-api-client';

describe('AuditLogPage', () => {
  it('lists audit records as metadata only', async () => {
    const client = new MockRelayApiClient();
    render(<AuditLogPage client={client} />);
    expect(
      await screen.findByText(/Metadata only/),
    ).toBeInTheDocument();
    const table = await screen.findByRole('table');
    expect(within(table).getByText('token.issue')).toBeInTheDocument();
    expect(within(table).getByText('allowlist.add')).toBeInTheDocument();
    expect(within(table).getAllByText('muse-hanah').length).toBe(2);
  });

  it('filters by action and paginates', async () => {
    const client = new MockRelayApiClient();
    render(<AuditLogPage client={client} />);
    const table = await screen.findByRole('table');
    await waitFor(() =>
      expect(within(table).getByText('token.issue')).toBeInTheDocument(),
    );
    fireEvent.change(screen.getByLabelText('Filter by action'), {
      target: { value: 'allowlist.add' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() =>
      expect(
        client.calls.some((c) => c.includes('"action":"allowlist.add"')),
      ).toBe(true),
    );
    // The table remounts while reloading: re-query it after the filter.
    const filteredTable = await screen.findByRole('table');
    expect(
      within(filteredTable).queryByText('token.issue'),
    ).not.toBeInTheDocument();
    expect(within(filteredTable).getByText('allowlist.add')).toBeInTheDocument();
    expect(screen.getByText(/Showing 1 of 1 records/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
  });
});
