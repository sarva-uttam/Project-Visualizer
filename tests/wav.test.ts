import { describe, expect, test } from 'vitest';
import { decodeWav, encodeWav16, mixToMono } from '../src/shared/wav.ts';

function floatWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  const frames = channels[0].length;
  const bytes = new Uint8Array(44 + frames * channels.length * 4);
  const v = new DataView(bytes.buffer);
  const ascii = (o: number, s: string): void => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  ascii(0, 'RIFF');
  v.setUint32(4, bytes.length - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 3, true);
  v.setUint16(22, channels.length, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels.length * 4, true);
  v.setUint16(32, channels.length * 4, true);
  v.setUint16(34, 32, true);
  ascii(36, 'data');
  v.setUint32(40, frames * channels.length * 4, true);
  for (let i = 0; i < frames; i++) channels.forEach((c, k) => v.setFloat32(44 + (i * channels.length + k) * 4, c[i], true));
  return bytes;
}

describe('WAV', () => {
  test('16-bit stereo round-trips within quantisation error and clips out-of-range samples', () => {
    const left = Float32Array.from([0, 0.5, -0.5, 2]);
    const right = Float32Array.from([0.25, -0.25, 1, -2]);
    const decoded = decodeWav(encodeWav16({ sampleRate: 44100, channels: [left, right] }));
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.channels).toHaveLength(2);
    expect(decoded.channels[0][1]).toBeCloseTo(0.5, 3);
    expect(decoded.channels[0][3]).toBeCloseTo(1, 3);
    expect(decoded.channels[1][3]).toBeCloseTo(-1, 3);
  });

  test('reads 32-bit float WAV', () => {
    const decoded = decodeWav(floatWav([Float32Array.from([0.1, -0.7])], 48000));
    expect(decoded.channels[0][1]).toBeCloseTo(-0.7, 6);
  });

  test('rejects non-WAV, unsupported formats and files without data', () => {
    expect(() => decodeWav(new Uint8Array(64))).toThrow(/Not a WAV/);
    const bad = floatWav([new Float32Array(4)], 48000);
    new DataView(bad.buffer).setUint16(34, 24, true); // claim 24-bit float
    expect(() => decodeWav(bad)).toThrow(/Unsupported/);
    const noData = floatWav([new Float32Array(4)], 48000).slice(0, 36);
    expect(() => decodeWav(noData)).toThrow(/no data/);
  });

  test('mixToMono averages channels and passes mono through', () => {
    const mono = Float32Array.from([0.2]);
    expect(mixToMono([mono])).toBe(mono);
    expect(mixToMono([Float32Array.from([1]), Float32Array.from([0])])[0]).toBeCloseTo(0.5, 6);
  });
});
