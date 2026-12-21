import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  SortableTableHead,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableEmptyRow,
  TableHead,
  TableHeader,
  TableLoadingRow,
  TableRow,
  TableSelectAllHead,
  TableSelectCell,
} from './table';
import { TableCard, TableCardField, TableCards } from './table-cards';

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <Table>
      <TableCaption>Danh sách agent</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Tên</TableHead>
          <TableHead align="right">Pending</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

describe('Table helpers', () => {
  it('keeps native semantics: caption, column scope, right alignment', () => {
    render(
      <Shell>
        <TableRow>
          <TableCell>muse-peter</TableCell>
          <TableCell align="right">3</TableCell>
        </TableRow>
      </Shell>,
    );
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('Danh sách agent').tagName).toBe('CAPTION');
    const pending = screen.getByRole('columnheader', { name: 'Pending' });
    expect(pending).toHaveAttribute('scope', 'col');
    expect(pending.className).toContain('text-right');
    expect(screen.getByRole('cell', { name: '3' }).className).toContain('text-right');
  });

  it('empty row spans the declared columns', () => {
    render(
      <Shell>
        <TableEmptyRow colSpan={2}>Chưa có agent nào</TableEmptyRow>
      </Shell>,
    );
    const cell = screen.getByRole('cell', { name: 'Chưa có agent nào' });
    expect(cell).toHaveAttribute('colspan', '2');
  });

  it('adversarial colSpan (0, negative, NaN, fractional) never breaks layout', () => {
    const { rerender } = render(
      <Shell>
        <TableEmptyRow colSpan={0}>trống</TableEmptyRow>
      </Shell>,
    );
    expect(screen.getByRole('cell', { name: 'trống' })).toHaveAttribute('colspan', '1');
    rerender(
      <Shell>
        <TableEmptyRow colSpan={Number.NaN}>trống</TableEmptyRow>
      </Shell>,
    );
    expect(screen.getByRole('cell', { name: 'trống' })).toHaveAttribute('colspan', '1');
    rerender(
      <Shell>
        <TableEmptyRow colSpan={-3}>trống</TableEmptyRow>
      </Shell>,
    );
    expect(screen.getByRole('cell', { name: 'trống' })).toHaveAttribute('colspan', '1');
    rerender(
      <Shell>
        <TableEmptyRow colSpan={2.9}>trống</TableEmptyRow>
      </Shell>,
    );
    expect(screen.getByRole('cell', { name: 'trống' })).toHaveAttribute('colspan', '2');
  });

  it('loading row announces once via role=status, skeleton aria-hidden', () => {
    const { container } = render(
      <Shell>
        <TableLoadingRow colSpan={2} label="Đang tải danh sách agent…" />
      </Shell>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Đang tải danh sách agent…');
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(0);
    // No fake data cells for screen readers to read as real rows.
    expect(screen.queryByRole('cell', { name: /muse-/ })).not.toBeInTheDocument();
  });

  it('sortable head: aria-sort on th, type=button never submits the form', () => {
    const onSort = vi.fn();
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Table>
          <TableHeader>
            <TableRow>
              <SortableTableHead sortDirection="asc" onSort={onSort}>
                Tên
              </SortableTableHead>
              <SortableTableHead sortDirection="desc" onSort={onSort} align="right">
                Pending
              </SortableTableHead>
              <SortableTableHead sortDirection={null} onSort={onSort}>
                Trạng thái
              </SortableTableHead>
            </TableRow>
          </TableHeader>
        </Table>
      </form>,
    );
    expect(screen.getByRole('columnheader', { name: /Tên/ })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    expect(screen.getByRole('columnheader', { name: /Pending/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    expect(screen.getByRole('columnheader', { name: /Trạng thái/ })).not.toHaveAttribute(
      'aria-sort',
    );
    const button = screen.getByRole('button', { name: /Tên/ });
    expect(button).toHaveAttribute('type', 'button');
    fireEvent.click(button);
    expect(onSort).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('sortable head without onSort is a plain header; disabled cannot sort', () => {
    const onSort = vi.fn();
    render(
      <Table>
        <TableHeader>
          <TableRow>
            <SortableTableHead sortDirection="desc">Chỉ hiển thị</SortableTableHead>
            <SortableTableHead onSort={onSort} disabled>
              Đã tắt
            </SortableTableHead>
          </TableRow>
        </TableHeader>
      </Table>,
    );
    expect(screen.queryByRole('button', { name: /Chỉ hiển thị/ })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /Chỉ hiển thị/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    const disabled = screen.getByRole('button', { name: /Đã tắt/ });
    expect(disabled).toBeDisabled();
    fireEvent.click(disabled);
    expect(onSort).not.toHaveBeenCalled();
  });

  it('select-all: indeterminate property + aria-checked=mixed, scope in label', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableSelectAllHead checked={false} indeterminate onChange={onChange} />
            <TableHead>Tên</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableSelectCell checked onChange={vi.fn()} label="Chọn agent muse-peter" />
            <TableCell>muse-peter</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const selectAll = screen.getByRole('checkbox', {
      name: 'Chọn tất cả hàng đang hiển thị',
    }) as HTMLInputElement;
    expect(selectAll.indeterminate).toBe(true);
    expect(selectAll).toHaveAttribute('aria-checked', 'mixed');
    expect(selectAll.checked).toBe(false);
    fireEvent.click(selectAll);
    expect(onChange).toHaveBeenCalledTimes(1);
    // All selected: indeterminate clears even if the prop lags behind.
    rerender(
      <Table>
        <TableHeader>
          <TableRow>
            <TableSelectAllHead checked indeterminate onChange={onChange} />
          </TableRow>
        </TableHeader>
      </Table>,
    );
    const all = screen.getByRole('checkbox', {
      name: 'Chọn tất cả hàng đang hiển thị',
    }) as HTMLInputElement;
    expect(all.indeterminate).toBe(false);
    expect(all).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('checkbox', { name: 'Chọn agent muse-peter' })).toBeNull();
  });

  it('row select cell carries a per-row label and honours disabled', () => {
    const onChange = vi.fn();
    render(
      <Table>
        <TableBody>
          <TableRow>
            <TableSelectCell checked={false} onChange={onChange} label="Chọn agent muse-ethan" disabled />
          </TableRow>
        </TableBody>
      </Table>,
    );
    const box = screen.getByRole('checkbox', { name: 'Chọn agent muse-ethan' });
    expect(box).toBeDisabled();
    // Native click on a disabled control is a no-op in real browsers
    // (fireEvent would synthetically dispatch through the disabled state).
    (box as HTMLInputElement).click();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('mobile cards are opt-in: a plain Table renders no card list', () => {
    render(
      <Shell>
        <TableRow>
          <TableCell>muse-peter</TableCell>
          <TableCell align="right">3</TableCell>
        </TableRow>
      </Shell>,
    );
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });

  it('opt-in cards render list + definition pairs, no table semantics', () => {
    render(
      <TableCards>
        <TableCard>
          <dl>
            <TableCardField label="Tên">muse-peter</TableCardField>
            <TableCardField label="Pending" align="right">
              3
            </TableCardField>
          </dl>
        </TableCard>
      </TableCards>,
    );
    expect(screen.getByRole('list')).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    expect(screen.getByText('Tên').tagName).toBe('DT');
    expect(screen.getByText('muse-peter').tagName).toBe('DD');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });
});
