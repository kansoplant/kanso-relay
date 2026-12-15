const starts = (b: Buffer, bytes: number[], offset = 0) =>
  bytes.every((value, index) => b[offset + index] === value);
const ascii = (b: Buffer, text: string, offset = 0) =>
  b.subarray(offset, offset + text.length).toString('ascii') === text;

export interface DetectedMime {
  mimeType: string;
  width?: number;
  height?: number;
}

function positiveDimensions(width: number, height: number): Partial<DetectedMime> {
  return width > 0 && height > 0 ? { width, height } : {};
}

function jpegDimensions(bytes: Buffer): Partial<DetectedMime> {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return {};
    let marker = bytes[offset + 1];
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1;
      marker = bytes[offset + 1];
    }
    if (marker === 0xd9 || marker === 0xda) return {};
    if (marker >= 0xd0 && marker <= 0xd7) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return {};
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isStartOfFrame && length >= 7) {
      return positiveDimensions(
        bytes.readUInt16BE(offset + 7),
        bytes.readUInt16BE(offset + 5),
      );
    }
    offset += 2 + length;
  }
  return {};
}

function webpDimensions(bytes: Buffer): Partial<DetectedMime> {
  if (bytes.length >= 30 && ascii(bytes, 'VP8X', 12)) {
    return positiveDimensions(
      bytes.readUIntLE(24, 3) + 1,
      bytes.readUIntLE(27, 3) + 1,
    );
  }
  if (bytes.length >= 25 && ascii(bytes, 'VP8L', 12) && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return positiveDimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
  }
  if (bytes.length >= 30 && ascii(bytes, 'VP8 ', 12)) {
    return positiveDimensions(
      bytes.readUInt16LE(26) & 0x3fff,
      bytes.readUInt16LE(28) & 0x3fff,
    );
  }
  return {};
}

/**
 * Detect from a bounded prefix. `zipMarkers` lets the caller stream-search a
 * large ZIP/Office file for entry names without retaining the whole file.
 */
export function detectMime(
  bytes: Buffer,
  filename: string,
  zipMarkers: ReadonlySet<string> = new Set(),
): DetectedMime | null {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    const dimensions = bytes.length >= 24
      ? positiveDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
      : {};
    return { mimeType: 'image/png', ...dimensions };
  }
  if (starts(bytes, [0xff, 0xd8, 0xff])) {
    return { mimeType: 'image/jpeg', ...jpegDimensions(bytes) };
  }
  if (ascii(bytes, 'GIF87a') || ascii(bytes, 'GIF89a')) {
    const dimensions = bytes.length >= 10
      ? positiveDimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
      : {};
    return { mimeType: 'image/gif', ...dimensions };
  }
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WEBP', 8)) {
    return { mimeType: 'image/webp', ...webpDimensions(bytes) };
  }
  if (ascii(bytes, '%PDF-')) return { mimeType: 'application/pdf' };
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WAVE', 8)) return { mimeType: 'audio/wav' };
  if (ascii(bytes, 'OggS')) return { mimeType: 'audio/ogg' };
  if (ascii(bytes, 'ID3') || starts(bytes, [0xff, 0xfb])) return { mimeType: 'audio/mpeg' };
  if (bytes.length > 12 && ascii(bytes, 'ftyp', 4)) {
    const brand = bytes.subarray(8, 12).toString('ascii');
    return { mimeType: brand.startsWith('M4A') ? 'audio/mp4' : 'video/mp4' };
  }
  if (starts(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return { mimeType: 'video/webm' };
  if (starts(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    const text = bytes.toString('latin1');
    const has = (marker: string) => zipMarkers.has(marker) || text.includes(marker);
    if (has('[Content_Types].xml') && has('word/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    }
    if (has('[Content_Types].xml') && has('xl/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    }
    if (has('[Content_Types].xml') && has('ppt/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
    }
    return { mimeType: 'application/zip' };
  }
  const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
  if (!sample.includes(0)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(sample);
      const lower = filename.toLowerCase();
      if (lower.endsWith('.md')) return { mimeType: 'text/markdown' };
      if (lower.endsWith('.csv')) return { mimeType: 'text/csv' };
      if (lower.endsWith('.json')) return { mimeType: 'application/json' };
      return { mimeType: 'text/plain' };
    } catch {
      return null;
    }
  }
  return null;
}

export function mimeMatches(declared: string, detected: string): boolean {
  const aliases: Record<string, string[]> = {
    'audio/x-wav': ['audio/wav'],
    'image/jpg': ['image/jpeg'],
    'application/x-zip-compressed': ['application/zip'],
  };
  return declared === detected || (aliases[declared] ?? []).includes(detected);
}
