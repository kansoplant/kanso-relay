import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AttachmentCard } from './attachment-card';
import { MarkdownPreview } from './markdown-preview';
import type { AttachmentPart } from '@/lib/attachment-preview';

const mdPart: AttachmentPart = {
  type: 'file', assetId: 'a1', filename: 'ke-hoach.md',
  mimeType: 'text/markdown', sizeBytes: 120, sha256: 'x',
};
const MD = '# Kế hoạch\n\n- Việc **một**\n- Việc hai\n\n<script>alert(1)</script>';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const imagePart = (assetId: string, filename: string): AttachmentPart => ({
  type: 'image', assetId, filename,
  mimeType: 'image/png', sizeBytes: 2048, sha256: assetId,
});
const png = () => new Blob(['png'], { type: 'image/png' });

function stubObjectUrls() {
  let seq = 0;
  const create = vi.fn(() => `blob:mock-${++seq}`);
  const revoke = vi.fn();
  vi.stubGlobal('URL', { ...URL, createObjectURL: create, revokeObjectURL: revoke });
  return { create, revoke };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('AttachmentCard (M8.6 PR2)', () => {
  it('shows a compact markdown card with excerpt and preview/source dialog', async () => {
    const onDownload = vi.fn(async () => new Blob([MD], { type: 'text/markdown' }));
    render(<AttachmentCard part={mdPart} onDownload={onDownload} />);
    expect(screen.getByText('ke-hoach.md')).toBeTruthy();
    expect(screen.getByText(/Markdown · 120 B/)).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/Kế hoạch Việc một/)).toBeTruthy());
    fireEvent.click(screen.getAllByRole('button', { name: 'Mở ke-hoach.md' })[0]);
    const dialog = await screen.findByRole('dialog', { name: 'ke-hoach.md' });
    expect(dialog.textContent).toContain('Việc');
    expect(dialog.querySelector('script')).toBeNull();
    // 320px: tabs wrap to their own row instead of overflowing header.
    const tablist = screen.getByRole('tablist', { name: 'Chế độ xem' });
    expect(tablist.className).toContain('order-4');
    expect(tablist.className).toContain('w-full');
    expect(tablist.className).toContain('sm:w-auto');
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

  it('creates no object URL when the image fetch resolves after unmount', async () => {
    const { create, revoke } = stubObjectUrls();
    const pending = deferred<Blob>();
    const { unmount } = render(
      <AttachmentCard part={imagePart('a5', 'late.png')} onDownload={() => pending.promise} />,
    );
    unmount(); // thread switch / logout while the fetch is in flight
    await act(async () => { pending.resolve(png()); });
    expect(create).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it('ignores a stale fetch after a thread switch (key change)', async () => {
    const { create, revoke } = stubObjectUrls();
    const stale = deferred<Blob>();
    const { rerender } = render(
      <AttachmentCard key="thread-1" part={imagePart('a6', 'old.png')}
        onDownload={() => stale.promise} />,
    );
    rerender(
      <AttachmentCard key="thread-2" part={imagePart('a7', 'new.png')}
        onDownload={async () => png()} />,
    );
    const img = await screen.findByRole('img', { name: 'new.png' });
    expect(img.getAttribute('src')).toBe('blob:mock-1');
    await act(async () => { stale.resolve(png()); });
    // The previous thread's late fetch created (and leaked) nothing.
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    expect(screen.getByRole('img', { name: 'new.png' }).getAttribute('src'))
      .toBe('blob:mock-1');
  });

  it('revokes the old URL when the card is reused for another asset', async () => {
    const { create, revoke } = stubObjectUrls();
    const onDownload = vi.fn(async () => png());
    const { rerender, unmount } = render(
      <AttachmentCard part={imagePart('a8', 'one.png')} onDownload={onDownload} />,
    );
    expect((await screen.findByRole('img', { name: 'one.png' }))
      .getAttribute('src')).toBe('blob:mock-1');
    // Same position, no key change by the caller: asset change alone
    // must drop the previous preview instead of keeping its URL alive.
    rerender(<AttachmentCard part={imagePart('a9', 'two.png')} onDownload={onDownload} />);
    expect(revoke).toHaveBeenCalledWith('blob:mock-1');
    expect((await screen.findByRole('img', { name: 'two.png' }))
      .getAttribute('src')).toBe('blob:mock-2');
    expect(create).toHaveBeenCalledTimes(2);
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:mock-2');
  });

  it('does not download when the fetch resolves after unmount', async () => {
    const { create } = stubObjectUrls();
    const pending = deferred<Blob>();
    const part: AttachmentPart = {
      type: 'file', assetId: 'a10', filename: 'report.pdf',
      mimeType: 'application/pdf', sizeBytes: 4096, sha256: 'p',
    };
    const { unmount } = render(
      <AttachmentCard part={part} onDownload={() => pending.promise} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Tải xuống' }));
    unmount(); // logout before the download fetch resolves
    await act(async () => { pending.resolve(new Blob(['pdf'])); });
    expect(create).not.toHaveBeenCalled();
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
    expect(screen.queryByRole('button', { name: 'Phóng to' })).toBeNull();
    expect(screen.getByText(/Quá lớn để xem trước/)).toBeTruthy();
    expect(onDownload).not.toHaveBeenCalled();
  });

  it('clicking the image opens the modal; no crude primary buttons', async () => {
    stubObjectUrls();
    render(<AttachmentCard part={imagePart('a11', 'moss.png')} onDownload={async () => png()} />);
    const img = await screen.findByRole('img', { name: 'moss.png' });
    expect(screen.queryByRole('button', { name: 'Phóng to' })).toBeNull();
    fireEvent.click(img);
    const dialog = await screen.findByRole('dialog', { name: 'moss.png' });
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe('blob:mock-1');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('video loads only on card click and plays in the modal', async () => {
    stubObjectUrls();
    const onDownload = vi.fn(async () => new Blob(['mp4'], { type: 'video/mp4' }));
    render(<AttachmentCard
      part={{ type: 'file', assetId: 'a12', filename: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 4096, sha256: 'v' }}
      onDownload={onDownload} />);
    expect(onDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Mở clip.mp4' }));
    const dialog = await screen.findByRole('dialog', { name: 'clip.mp4' });
    await waitFor(() => expect(dialog.querySelector('video')).toBeTruthy());
    expect(dialog.querySelector('video')?.getAttribute('src')).toBe('blob:mock-1');
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('video card shows a play placeholder and fetches nothing until clicked', async () => {
    stubObjectUrls();
    const onDownload = vi.fn(async () => new Blob(['mp4'], { type: 'video/mp4' }));
    render(<AttachmentCard
      part={{ type: 'file', assetId: 'a15', filename: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 4096, sha256: 'v' }}
      onDownload={onDownload} />);
    expect(screen.getByRole('button', { name: 'Phát video clip.mp4' })).toBeTruthy();
    expect(onDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Phát video clip.mp4' }));
    const dialog = await screen.findByRole('dialog', { name: 'clip.mp4' });
    await waitFor(() => expect(dialog.querySelector('video')).toBeTruthy());
    expect(dialog.querySelector('video')?.hasAttribute('controls')).toBe(true);
    expect(dialog.querySelector('video')?.hasAttribute('autoplay')).toBe(true);
    expect(onDownload).toHaveBeenCalledTimes(1);
  });

  it('audio plays inline in the card, loads only on first play, no modal', async () => {
    const { revoke } = stubObjectUrls();
    const play = vi.fn(async () => undefined);
    const pause = vi.fn();
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(play);
    vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(pause);
    const onDownload = vi.fn(async () => new Blob(['mp3'], { type: 'audio/mpeg' }));
    const { container, unmount } = render(<AttachmentCard
      part={{ type: 'file', assetId: 'a16', filename: 'voice.mp3', mimeType: 'audio/mpeg', sizeBytes: 8192, sha256: 'a' }}
      onDownload={onDownload} />);
    expect(onDownload).not.toHaveBeenCalled();
    expect(container.querySelector('audio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Phát voice.mp3' }));
    await waitFor(() => expect(container.querySelector('audio')).toBeTruthy());
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:mock-1');
    await waitFor(() => expect(play).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDownload).toHaveBeenCalledTimes(1);
    // Progress/time UI present; header click must not open a modal.
    expect(screen.getByLabelText('Tiến trình voice.mp3')).toBeTruthy();
    expect(screen.getByText(/0:00 \/ 0:00/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'voice.mp3' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:mock-1');
  });

  it('other files open a metadata modal with download, no fetch', async () => {
    const onDownload = vi.fn(async () => new Blob());
    render(<AttachmentCard
      part={{ type: 'file', assetId: 'a13', filename: 'data.zip', mimeType: 'application/zip', sizeBytes: 2048, sha256: 'z' }}
      onDownload={onDownload} />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở data.zip' }));
    const dialog = await screen.findByRole('dialog', { name: 'data.zip' });
    expect(dialog.textContent).toContain('không xem trực tiếp được');
    expect(onDownload).not.toHaveBeenCalled();
  });

  it('download is a subtle icon-button and media spacing uses tokens', async () => {
    stubObjectUrls();
    const { container } = render(
      <AttachmentCard part={imagePart('a14', 'moss.png')} onDownload={async () => png()} />,
    );
    await screen.findByRole('img', { name: 'moss.png' });
    const download = screen.getByRole('button', { name: 'Tải xuống' });
    expect(download.textContent).toBe('');
    expect(download.querySelector('svg')).toBeTruthy();
    expect(download.className).not.toContain('underline');
    expect(container.innerHTML).toContain('--attachment-card-media-gap');
    expect(container.innerHTML).toContain('--attachment-card-padding');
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
