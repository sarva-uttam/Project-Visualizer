// File checks shared by the local server and the browser build.

export type ArtworkType = 'jpg' | 'png' | 'webp';

/** Identifies JPG / PNG / WebP from their magic bytes (never trusts the name). */
export function detectImageType(bytes: Uint8Array): ArtworkType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  const ascii = (a: number, b: number): string => String.fromCharCode(...bytes.subarray(a, b));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'audio.mp3';
  const cleaned = base.replace(/[^\w .()-]/g, '_').slice(0, 120);
  return cleaned || 'audio.mp3';
}

/** "My Show.mp3" -> "My Show-portrait.mp4" */
export function exportFileName(sourceName: string): string {
  return `${sourceName.replace(/\.mp3$/i, '') || 'conversation'}-portrait.mp4`;
}
