const starts = (b: Buffer, bytes: number[], offset = 0) =>
  bytes.every((value, index) => b[offset + index] === value);
const ascii = (b: Buffer, text: string, offset = 0) =>
  b.subarray(offset, offset + text.length).toString('ascii') === text;

export interface DetectedMime {
  mimeType: string;
  width?: number;
  height?: number;
}

export function detectMime(bytes: Buffer, filename: string): DetectedMime | null {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (starts(bytes, [0xff, 0xd8, 0xff])) return { mimeType: 'image/jpeg' };
  if (ascii(bytes, 'GIF87a') || ascii(bytes, 'GIF89a')) {
    return { mimeType: 'image/gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (ascii(bytes, 'RIFF') && ascii(bytes, 'WEBP', 8)) return { mimeType: 'image/webp' };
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
    if (text.includes('[Content_Types].xml') && text.includes('word/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    }
    if (text.includes('[Content_Types].xml') && text.includes('xl/')) {
      return { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    }
    if (text.includes('[Content_Types].xml') && text.includes('ppt/')) {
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
