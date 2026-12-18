import { describe, expect, it } from 'vitest';
import {
  previewBlockedBySize, previewKind,
  IMAGE_PREVIEW_MAX_BYTES, MEDIA_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES, type AttachmentPart,
} from './attachment-preview';

const part = (over: Partial<AttachmentPart>): AttachmentPart => ({
  type: 'file', assetId: 'a1', filename: 'note.md',
  mimeType: 'text/markdown', sizeBytes: 100, sha256: 'x', ...over,
});

describe('attachment preview policy (M8.6 PR2)', () => {
  it('previews markdown/text up to 1 MiB only', () => {
    expect(previewKind(part({}))).toBe('markdown');
    expect(previewKind(part({ filename: 'a.txt', mimeType: 'text/plain' }))).toBe('text');
    expect(previewKind(part({ sizeBytes: TEXT_PREVIEW_MAX_BYTES }))).toBe('markdown');
    const big = part({ sizeBytes: TEXT_PREVIEW_MAX_BYTES + 1 });
    expect(previewKind(big)).toBe('download');
    expect(previewBlockedBySize(big)).toBe(true);
  });

  it('previews raster images up to 10 MiB only', () => {
    const image = part({ type: 'image', filename: 'moss.png', mimeType: 'image/png' });
    expect(previewKind(image)).toBe('image');
    const big = { ...image, sizeBytes: IMAGE_PREVIEW_MAX_BYTES + 1 };
    expect(previewKind(big)).toBe('download');
    expect(previewBlockedBySize(big)).toBe(true);
  });

  it('previews video/audio/PDF in the modal up to 50 MiB only', () => {
    expect(previewKind(part({ filename: 'x.mp4', mimeType: 'video/mp4' }))).toBe('video');
    expect(previewKind(part({ filename: 'x.wav', mimeType: 'audio/wav' }))).toBe('audio');
    expect(previewKind(part({ filename: 'x.pdf', mimeType: 'application/pdf' }))).toBe('pdf');
    const big = part({ filename: 'x.mp4', mimeType: 'video/mp4', sizeBytes: MEDIA_PREVIEW_MAX_BYTES + 1 });
    expect(previewKind(big)).toBe('download');
    expect(previewBlockedBySize(big)).toBe(true);
  });

  it('never previews SVG, HTML or archives', () => {
    expect(previewKind(part({ type: 'image', filename: 'x.svg', mimeType: 'image/svg+xml' }))).toBe('download');
    expect(previewKind(part({ filename: 'x.html', mimeType: 'text/html' }))).toBe('download');
    expect(previewKind(part({ filename: 'x.zip', mimeType: 'application/zip' }))).toBe('download');
  });
});
