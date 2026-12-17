/**
 * Shared pagination controls for dashboard list pages (M4, Worker B).
 * Page size is fixed at the API default (50); the server clamps any
 * `limit` above 100, so the client never asks for more.
 */

import { Button } from '@/components/ui/button';

export const PAGE_SIZE = 50;

export interface PaginationProps {
  total: number;
  offset: number;
  limit?: number;
  onPage: (offset: number) => void;
}

export function Pagination({ total, offset, limit = PAGE_SIZE, onPage }: PaginationProps) {
  const page = Math.floor(offset / limit) + 1;
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const start = total === 0 ? 0 : offset + 1;
  const end = Math.min(offset + limit, total);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
      <span aria-live="polite">
        {total === 0 ? 'No items' : `Showing ${start}–${end} of ${total}`}
      </span>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={offset <= 0}
          onClick={() => onPage(Math.max(0, offset - limit))}
        >
          Previous
        </Button>
        <span aria-label="Page">
          Page {page} of {pageCount}
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={offset + limit >= total}
          onClick={() => onPage(offset + limit)}
        >
          Next
        </Button>
      </div>
    </div>
  );
}
