// 16-bit PCM audio, the one sample format used for editing, playback and
// export, plus minimal WAV (RIFF) reading and writing.
// Channel data is kept planar: one Int16Array per channel.

export interface Pcm16 {
  readonly sampleRate: number;
  readonly channels: readonly Int16Array[];
}

export const INT16_SCALE = 32768;
const HEADER_BYTES = 44;

export function toInt16(x: number): number {
  return Math.max(-INT16_SCALE, Math.min(INT16_SCALE - 1, Math.round(x * INT16_SCALE)));
}

export function encodeWav(audio: Pcm16): Uint8Array {
  const count = audio.channels.length;
  const frames = audio.channels[0]?.length ?? 0;
  const dataBytes = frames * count * 2;
  const buffer = new ArrayBuffer(HEADER_BYTES + dataBytes);
  const view = new DataView(buffer);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, count, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * count * 2, true);
  view.setUint16(32, count * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);
  const data = new Int16Array(buffer, HEADER_BYTES);
  audio.channels.forEach((channel, c) => {
    for (let i = 0; i < frames; i++) data[i * count + c] = channel[i];
  });
  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function readAscii(view: DataView, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}

/** Decodes a 16-bit PCM WAV. Throws on anything else. */
export function decodeWav(bytes: Uint8Array): Pcm16 {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') throw new Error('Not a WAV file');
  let format: { readonly code: number; readonly count: number; readonly sampleRate: number; readonly bits: number } | null = null;
  for (let offset = 12; offset + 8 <= bytes.byteLength; ) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = { code: view.getUint16(body, true), count: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === 'data') {
      if (format?.code !== 1 || format.bits !== 16) throw new Error('Unsupported WAV format (16-bit PCM expected)');
      return { sampleRate: format.sampleRate, channels: readChannels(view, body, Math.min(size, bytes.byteLength - body), format.count) };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV file has no data chunk');
}

function readChannels(view: DataView, start: number, size: number, count: number): Int16Array[] {
  const frames = Math.floor(size / (2 * count));
  return Array.from({ length: count }, (_v, c) => {
    const out = new Int16Array(frames);
    for (let i = 0; i < frames; i++) out[i] = view.getInt16(start + (i * count + c) * 2, true);
    return out;
  });
}

/** Converts decoded float channels (above two channels they are mixed down to stereo) to 16-bit. */
export function pcmFromFloat(channels: readonly Float32Array[], sampleRate: number): Pcm16 {
  const count = Math.min(2, channels.length);
  return {
    sampleRate,
    channels: Array.from({ length: count }, (_v, c) => {
      const sources = channels.length <= 2 ? [channels[c]] : channels.filter((_ch, i) => i % 2 === c);
      const out = new Int16Array(channels[0].length);
      for (let i = 0; i < out.length; i++) {
        let sum = 0;
        for (const s of sources) sum += s[i];
        out[i] = toInt16(sum / sources.length);
      }
      return out;
    }),
  };
}
