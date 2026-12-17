import type { ReactNode } from 'react';

/**
 * Safe Markdown subset for attachment preview (M8.6 PR2).
 *
 * Renders React nodes only — never `dangerouslySetInnerHTML` — so raw
 * HTML/script in agent-authored files stays inert text. Supported:
 * headings, paragraphs, bold/italic/inline code, links (http/https
 * only), unordered/ordered lists, blockquotes, fenced code, tables,
 * horizontal rules. Anything else renders as plain text.
 */

const INLINE_RE = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|`[^`\n]+`|\[[^\]]+\]\([^)\s]+\))/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return text.split(INLINE_RE).filter(Boolean).map((chunk, index) => {
    const key = `${keyPrefix}-${index}`;
    if ((chunk.startsWith('**') && chunk.endsWith('**'))
      || (chunk.startsWith('__') && chunk.endsWith('__'))) {
      return <strong key={key}>{renderInline(chunk.slice(2, -2), key)}</strong>;
    }
    if ((chunk.startsWith('*') && chunk.endsWith('*'))
      || (chunk.startsWith('_') && chunk.endsWith('_'))) {
      return <em key={key}>{renderInline(chunk.slice(1, -1), key)}</em>;
    }
    if (chunk.startsWith('`') && chunk.endsWith('`')) {
      return (
        <code key={key} className="rounded-[var(--radius-xs)] bg-[var(--bg-subtle)] px-1 font-[family-name:var(--font-mono)] text-[length:var(--text-caption1)]">
          {chunk.slice(1, -1)}
        </code>
      );
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(chunk);
    if (link) {
      const [, label, href] = link;
      if (/^https?:\/\//i.test(href)) {
        return (
          <a key={key} href={href} target="_blank" rel="noreferrer"
            className="font-medium text-[var(--primary-900)] underline">
            {label}
          </a>
        );
      }
      return <span key={key}>{label}</span>;
    }
    return <span key={key}>{chunk}</span>;
  });
}

function isTableDivider(line: string): boolean {
  return /^\|?[\s:|-]+\|?$/.test(line) && line.includes('-');
}

function tableCells(line: string): string[] {
  return line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
}

export function MarkdownPreview({ source }: { source: string }) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  const paraClass = 'my-[var(--space-2)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] text-[var(--text-primary)]';

  while (i < lines.length) {
    const line = lines[i];
    const key = `b${i}`;
    if (!line.trim()) { i += 1; continue; }

    if (/^```/.test(line)) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) { code.push(lines[i]); i += 1; }
      i += 1; // closing fence (or EOF)
      blocks.push(
        <pre key={key} className="my-[var(--space-2)] overflow-x-auto rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] font-[family-name:var(--font-mono)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-primary)]">
          {code.join('\n')}
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const size = level === 1
        ? 'text-[length:var(--text-title3)] leading-[var(--leading-title3)]'
        : level === 2
          ? 'text-[length:var(--text-headline)] leading-[var(--leading-headline)]'
          : 'text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)]';
      blocks.push(
        <p key={key} className={`mb-[var(--space-2)] mt-[var(--space-4)] font-semibold text-[var(--text-primary)] first:mt-0 ${size}`}>
          {renderInline(heading[2], key)}
        </p>,
      );
      i += 1;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={key} className="my-[var(--space-3)] border-[var(--border-default)]" />);
      i += 1;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
      const head = tableCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={key} className="my-[var(--space-2)] overflow-x-auto">
          <table className="w-full border-collapse text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]">
            <thead>
              <tr>{head.map((cell, c) => (
                <th key={c} className="border border-[var(--border-default)] bg-[var(--bg-subtle)] px-[var(--space-2)] py-[var(--space-1)] text-left font-semibold">
                  {renderInline(cell, `${key}h${c}`)}
                </th>
              ))}</tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>{head.map((_, c) => (
                  <td key={c} className="border border-[var(--border-default)] px-[var(--space-2)] py-[var(--space-1)]">
                    {renderInline(row[c] ?? '', `${key}r${r}c${c}`)}
                  </td>
                ))}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      const itemRe = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      while (i < lines.length) {
        const item = itemRe.exec(lines[i]);
        if (!item) break;
        items.push(item[1]);
        i += 1;
      }
      const List = ordered ? 'ol' : 'ul';
      blocks.push(
        <List key={key} className={`my-[var(--space-2)] pl-[var(--space-5)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] ${ordered ? 'list-decimal' : 'list-disc'}`}>
          {items.map((item, index) => (
            <li key={index} className="my-[var(--space-1)]">{renderInline(item, `${key}i${index}`)}</li>
          ))}
        </List>,
      );
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={key} className="my-[var(--space-2)] border-l-2 border-[var(--border-strong)] pl-[var(--space-3)] text-[var(--text-secondary)]">
          {renderInline(quoted.join(' '), key)}
        </blockquote>,
      );
      continue;
    }

    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && lines[i].trim()
      && !/^(#{1,6}\s|```|\s*[-*+]\s|\s*\d+[.)]\s|\s*>)/.test(lines[i])) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    blocks.push(<p key={key} className={paraClass}>{renderInline(paragraph.join(' '), key)}</p>);
  }

  return <div>{blocks}</div>;
}

/** Plain-text excerpt for the compact card (markdown markers stripped). */
export function markdownExcerpt(source: string, maxChars = 220): string {
  const text = source
    .replace(/^\|?[\s:|-]+\|?$/gm, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>\s-]+/gm, '')
    .replace(/[*_`|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxChars ? `${text.slice(0, maxChars).trimEnd()}…` : text;
}
