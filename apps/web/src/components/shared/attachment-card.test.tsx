import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentCard } from './attachment-card';
import { MarkdownPreview } from './markdown-preview';
import type { AttachmentPart } from '@/lib/attachment-preview';

const mdPart: AttachmentPart = {
  type: 'file', assetId: 'a1', filename: 'ke-hoach.md',
  mimeType: 'text/markdown', sizeBytes: 120, sha256: 'x',
};
const MD = '# Kế hoạch\n\n- Việc **một**\n- Việc hai\n\n<script>alert(1)</script>';

afterEach(() => vi.restoreAllMocks());

describe('AttachmentCard (M8.6 PR2)', () => {
  it('shows a compact markdown card with excerpt and preview/source dialog', async () => {
    const onDownload = vi.fn(async () => new Blob([MD], { type: 'text/markdown' }));
    render(<AttachmentCard part={mdPart} onDownload={onDownload} />);
    expect(screen.getByText('ke-hoach.md')).toBeTruthy();
    expect(screen.getByText(/Markdown · 120 B/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Kế hoạch Việc một/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Xem trước' }));
    const dialog = await screen.findByRole('dialog', { name: 'ke-hoach.md' });
    expect(dialog.textContent).toContain('Việc');
    expect(dialog.querySelector('script')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Mã nguồn' }));
    expect(dialog.textContent).toContain('# Kế hoạch');
    expect(dialog.textContent).toContain('<script>alert(1)</script>');
    fireEvent.click(screen.getByRole('button', { name: 'Đóng' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('renders raster images inline and revokes the object URL on unmount', async () => {
    const create = vi.fn(() => 'blob:mock-image');
    const revoke = vi.fn();
    vi.stubGlobal('URL', { ...URL, createObjectURL: create, revokeObjectURL: revoke });
    const part: AttachmentPart = {
      type: 'image', assetId: 'a2', filename: 'moss.png',
      mimeType: 'image/png', sizeBytes: 2048, sha256: 'y',
    };
    const { unmount } = render(
      <AttachmentCard part={part} onDownload={async () => new Blob(['png'], { type: 'image/png' })} />,
    );
    const img = await screen.findByRole('img', { name: 'moss.png' });
    expect(img.getAttribute('src')).toBe('blob:mock-image');
    expect(img.getAttribute('loading')).toBe('lazy');
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:mock-image');
  });

  it('keeps SVG and oversize files download-only without fetching', () => {
    const onDownload = vi.fn(async () => new Blob());
    render(<AttachmentCard
      part={{ type: 'image', assetId: 'a3', filename: 'logo.svg', mimeType: 'image/svg+xml', sizeBytes: 10, sha256: 'z' }}
      onDownload={onDownload} />);
    render(<AttachmentCard
      part={{ ...mdPart, assetId: 'a4', filename: 'big.md', sizeBytes: 2 * 1024 * 1024 }}
      onDownload={onDownload} />);
    expect(screen.getAllByRole('button', { name: 'Tải xuống' })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Xem trước' })).toBeNull();
    expect(screen.getByText(/Quá lớn để xem trước/)).toBeTruthy();
    expect(onDownload).not.toHaveBeenCalled();
  });

  it('falls back to download when the authorised fetch fails (e.g. grant revoked)', async () => {
    render(<AttachmentCard part={mdPart}
      onDownload={async () => { throw new Error('404'); }} />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Tải xuống' })).toBeTruthy();
  });
});

describe('MarkdownPreview safety', () => {
  it('renders the safe subset and keeps raw HTML inert', () => {
    const { container } = render(
      <MarkdownPreview source={'# T\n\n**đậm** [x](https://example.com) [y](javascript:alert(1))\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<img src=x onerror=alert(1)>'} />,
    );
    expect(container.querySelector('strong')?.textContent).toBe('đậm');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(container.querySelector('table')).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
