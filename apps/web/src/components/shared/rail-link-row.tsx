import { formatDateTimeShort } from '@/lib/format';
import { RailRowContent } from './rail-file-row';

/**
 * Compact one-line host/path label for a link row; the full
 * URL stays the link target and `title` tooltip.
 */
export function compactLinkLabel(raw: string): string {
  try {
    const url = new URL(raw);
    const path = url.pathname === '/' ? '' : url.pathname;
    const label = `${url.host}${path}`;
    return label.length > 42 ? `${label.slice(0, 41)}…` : label;
  } catch { return raw.length > 42 ? `${raw.slice(0, 41)}…` : raw; }
}

function LinkIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"
      strokeLinejoin="round">
      <path d="M10 14a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 10a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </svg>
  );
}

/**
 * File-rail link row: the same frame as RailFileRow (36px icon
 * box, one-line host/path name, small one-line metadata), with
 * the whole row as one external link and a trailing ↗ mark.
 * Metadata stays short: `Liên kết · người gửi · dd/MM/yyyy HH:mm`.
 */
export function RailLinkRow({ url, sender, createdAt }: {
  url: string;
  sender: string;
  /** ISO timestamp of the message carrying the link. */
  createdAt: string;
}) {
  return (
    <a href={url} target="_blank" rel="noreferrer" title={url}
      className="flex min-h-11 w-full min-w-0 items-center gap-[var(--space-3)] rounded-[var(--radius-md)] text-left transition-[transform,opacity] active:scale-[0.99] active:opacity-80 focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
      <RailRowContent icon={<LinkIcon />} title={compactLinkLabel(url)}
        titleAttr={url}
        meta={`Liên kết · ${sender} · ${formatDateTimeShort(createdAt)}`}
        trailing={(
          <span aria-hidden className="shrink-0 text-[var(--text-muted)]">
            ↗
          </span>
        )} />
    </a>
  );
}
