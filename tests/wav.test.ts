import { describe, expect, test } from 'vitest';
import { decodeFailure, exportFileName, isAudioName, m4aCodec } from '../src/shared/files.ts';
import { timelinePeaks } from '../src/shared/peaks.ts';
import { decodeWav, encodeWav, pcmFromFloat } from '../src/shared/wav.ts';

describe('WAV and PCM', () => {
  test('16-bit stereo round-trips exactly', () => {
    const audio = { sampleRate: 44100, channels: [Int16Array.from([0, 5, -32768, 32767]), Int16Array.from([1, -2, 3, -4])] };
    expect(decodeWav(encodeWav(audio))).toEqual(audio);
  });

  test('rejects non-WAV, other formats and files without data', () => {
    expect(() => decodeWav(new Uint8Array(64))).toThrow(/Not a WAV/);
    const wav = encodeWav({ sampleRate: 48000, channels: [new Int16Array(4)] });
    const float = wav.slice();
    new DataView(float.buffer).setUint16(20, 3, true);
    expect(() => decodeWav(float)).toThrow(/Unsupported/);
    expect(() => decodeWav(wav.slice(0, 36))).toThrow(/no data/);
  });

  test('decoded floats are clipped, and more than two channels become stereo', () => {
    expect([...pcmFromFloat([Float32Array.from([0.5, 2, -2])], 48000).channels[0]]).toEqual([16384, 32767, -32768]);
    const surround = [0.5, 0.25, 0.25, 0.25].map((v) => Float32Array.from([v]));
    expect(pcmFromFloat(surround, 48000).channels.map((c) => c[0])).toEqual([12288, 8192]);
  });

  test('timeline peaks keep the loudest sample of either channel', () => {
    const left = new Int16Array(200);
    const right = new Int16Array(200);
    left[10] = 16384;
    right[150] = -32768;
    expect([...timelinePeaks({ sampleRate: 48000, channels: [left, right] })]).toEqual([128, 255, 0]);
  });
});

describe('recording files', () => {
  const stsd = (fourcc: string): Uint8Array => new TextEncoder().encode(`....moovsss....stsd\0\0\0\0\0\0\0\x01\0\0\0\x24${fourcc}......`);

  test('accepts MP3 and M4A names and names the video after them', () => {
    expect(['a.mp3', 'B.M4A', 'c.wav', 'mp3'].map(isAudioName)).toEqual([true, true, false, false]);
    expect(exportFileName('Episode 10.m4a')).toBe('Episode 10-portrait.mp4');
  });

  test('names the codec that cannot be decoded', () => {
    expect(m4aCodec(stsd('mp4a'))).toBe('AAC');
    expect(m4aCodec(new Uint8Array(50))).toBeNull();
    expect(decodeFailure('x.m4a', m4aCodec(stsd('alac')), 'this browser')).toMatch(/Apple Lossless.*this browser cannot decode.*Convert/);
    expect(decodeFailure('x.m4a', 'AAC', 'this browser')).toMatch(/AAC/);
    expect(decodeFailure('x.mp3', null, 'the local server')).toMatch(/not really an MP3/);
  });
});
