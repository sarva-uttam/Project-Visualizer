// File checks shared by the local server and the browser build.

export type ArtworkType = 'jpg' | 'png' | 'webp';

/** Identifies JPG / PNG / WebP from their magic bytes (never trusts the name). */
export function detectImageType(bytes: Uint8Array): ArtworkType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  return null;
}

export type VideoType = 'mp4' | 'webm';

/** Bytes needed to recognise a photo or video. */
export const MEDIA_HEADER_BYTES = 64;
export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
export const IMAGE_TOO_LARGE = 'That image is larger than 40 MB.';
export const VIDEO_TOO_LARGE = 'That video is larger than 500 MB.';
export const WRONG_BACKGROUND_TYPE = 'The background must be a JPG, PNG or WebP photo, or an MP4 or WebM video.';

/** Files built like an MP4 that are something else: QuickTime movies and HEIC/AVIF photos. */
const NOT_MP4 = /^(qt {2}|hei|hev|mif1|msf1|avif|avis)/;

/** Identifies MP4 / WebM from the first bytes (never trusts the name). */
export function detectVideoType(bytes: Uint8Array): VideoType | null {
  if (bytes.length < 12) return null;
  if (ascii(bytes, 4, 8) === 'ftyp') return NOT_MP4.test(ascii(bytes, 8, 12)) ? null : 'mp4';
  const ebml = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  return ebml && ascii(bytes, 4, MEDIA_HEADER_BYTES).includes('webm') ? 'webm' : null;
}

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

const AUDIO_NAME = /\.(mp3|m4a)$/i;

export const isAudioName = (name: string): boolean => AUDIO_NAME.test(name);
export const audioExtension = (name: string): 'mp3' | 'm4a' => (/\.m4a$/i.test(name) ? 'm4a' : 'mp3');
export const wrongAudioType = (name: string): string => `“${name}” is not an MP3 or M4A file. Please choose a .mp3 or .m4a recording.`;

const CODEC_NAMES: Readonly<Record<string, string>> = {
  alac: 'Apple Lossless (ALAC)',
  drms: 'copy-protected AAC (DRM)',
  enca: 'encrypted audio (DRM)',
  'ac-3': 'Dolby Digital (AC-3)',
  'ec-3': 'Dolby Digital Plus (E-AC-3)',
  'ac-4': 'Dolby AC-4',
  samr: 'AMR narrowband',
  sawb: 'AMR wideband',
  Opus: 'Opus',
  fLaC: 'FLAC',
  mp4a: 'AAC',
};

/** Name of the audio codec inside an M4A/MP4 file, read from its sample description; null if there is none. */
export function m4aCodec(bytes: Uint8Array): string | null {
  for (let i = bytes.indexOf(0x73); i >= 0 && i + 20 <= bytes.length; i = bytes.indexOf(0x73, i + 1)) {
    if (bytes[i + 1] !== 0x74 || bytes[i + 2] !== 0x73 || bytes[i + 3] !== 0x64) continue; // "stsd"
    const name = CODEC_NAMES[ascii(bytes, i + 16, i + 20)];
    if (name) return name;
  }
  return null;
}

/** Encrypted audio may "decode" without an error, but only to noise. */
export const isProtected = (codec: string | null): boolean => codec?.includes('DRM') ?? false;

/** Explains a failed decode. `where` is who tried: "this browser" or "the local server". */
export function decodeFailure(name: string, codec: string | null, where: 'this browser' | 'the local server'): string {
  if (isProtected(codec)) return `The audio in “${name}” is ${codec}, so it cannot be opened here. Use an unprotected .m4a or .mp3.`;
  if (codec && codec !== 'AAC') return `The audio in “${name}” is ${codec}, which ${where} cannot decode. Convert it to a normal AAC .m4a or an .mp3 and import it again.`;
  if (codec === 'AAC' && where === 'this browser') return `This browser cannot decode the AAC audio in “${name}”. The file may be damaged, or the browser may lack AAC support: try current Chrome, Edge or Safari, or convert it to .mp3.`;
  return `“${name}” could not be decoded. It is damaged or not really an ${audioExtension(name).toUpperCase()} file. Try exporting it again as .mp3 or .m4a.`;
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'audio.mp3';
  const cleaned = base.replace(/[^\w .()-]/g, '_').slice(-120);
  return cleaned || 'audio.mp3';
}

export const baseName = (sourceName: string): string => sourceName.replace(AUDIO_NAME, '') || 'recording';

/** "My Show.mp3" -> "My Show-portrait.mp4" */
export const exportFileName = (sourceName: string): string => `${baseName(sourceName)}-portrait.mp4`;
