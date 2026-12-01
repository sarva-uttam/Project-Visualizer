// Minimal WAV (RIFF) encoding/decoding for 16-bit PCM and 32-bit float.
// Channel data is kept planar: one Float32Array per channel.

export interface PcmAudio {
  readonly sampleRate: number;
  readonly channels: readonly Float32Array[];
}

const HEADER_BYTES = 44;

export function encodeWav16(audio: PcmAudio): Uint8Array {
  const channelCount = audio.channels.length;
  const frames = audio.channels[0]?.length ?? 0;
  const dataBytes = frames * channelCount * 2;
  const buffer = new ArrayBuffer(HEADER_BYTES + dataBytes);
  const view = new DataView(buffer);
  writeHeader(view, { channelCount, sampleRate: audio.sampleRate, bitsPerSample: 16, format: 1, dataBytes });
  let offset = HEADER_BYTES;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channelCount; c++) {
      const s = Math.max(-1, Math.min(1, audio.channels[c][i]));
      view.setInt16(offset, Math.round(s * 32767), true);
      offset += 2;
    }
  }
  return new Uint8Array(buffer);
}

interface HeaderFields {
  channelCount: number;
  sampleRate: number;
  bitsPerSample: number;
  format: number;
  dataBytes: number;
}

function writeHeader(view: DataView, h: HeaderFields): void {
  const blockAlign = (h.channelCount * h.bitsPerSample) / 8;
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + h.dataBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, h.format, true);
  view.setUint16(22, h.channelCount, true);
  view.setUint32(24, h.sampleRate, true);
  view.setUint32(28, h.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, h.bitsPerSample, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, h.dataBytes, true);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function readAscii(view: DataView, offset: number, length: number): string {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}

/** Decodes 16-bit PCM or 32-bit float WAV. Throws on anything else. */
export function decodeWav(bytes: Uint8Array): PcmAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0, 4) !== 'RIFF' || readAscii(view, 8, 4) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let offset = 12;
  let format = 0;
  let channelCount = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = view.getUint16(body, true);
      channelCount = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
      if (format === 0xfffe) format = view.getUint16(body + 24, true);
    } else if (id === 'data') {
      const dataSize = Math.min(size, bytes.byteLength - body);
      return readSamples(view, body, dataSize, { format, channelCount, sampleRate, bitsPerSample });
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV file has no data chunk');
}

function readSamples(
  view: DataView,
  start: number,
  size: number,
  f: { format: number; channelCount: number; sampleRate: number; bitsPerSample: number },
): PcmAudio {
  const isPcm16 = f.format === 1 && f.bitsPerSample === 16;
  const isFloat32 = f.format === 3 && f.bitsPerSample === 32;
  if (!isPcm16 && !isFloat32) throw new Error(`Unsupported WAV format ${f.format}/${f.bitsPerSample}-bit`);
  const bytesPerSample = f.bitsPerSample / 8;
  const frames = Math.floor(size / (bytesPerSample * f.channelCount));
  const channels = Array.from({ length: f.channelCount }, () => new Float32Array(frames));
  let offset = start;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < f.channelCount; c++) {
      channels[c][i] = isPcm16 ? view.getInt16(offset, true) / 32768 : view.getFloat32(offset, true);
      offset += bytesPerSample;
    }
  }
  return { sampleRate: f.sampleRate, channels };
}

export function mixToMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const frames = channels[0].length;
  const mono = new Float32Array(frames);
  for (const ch of channels) for (let i = 0; i < frames; i++) mono[i] += ch[i] / channels.length;
  return mono;
}
