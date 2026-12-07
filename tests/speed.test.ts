import { describe, expect, test } from 'vitest';
import { finish } from '../src/shared/radio.ts';
import { lengthAtSpeed, parseSpeed, speedSteps } from '../src/shared/speed.ts';
import { analyseTrack, renderTrack } from '../src/shared/track.ts';
import type { Pcm16 } from '../src/shared/wav.ts';
import { RATE, hiss, rmsDb, silence, toPcm, voice } from './voice.ts';

const source = toPcm(silence(0.5), voice(140, 0.2, 2.5), silence(1), voice(140, 0.2, 2), silence(0.5), hiss(0.2, 0.5));
const at = (rate: number, preservePitch: boolean, input: Pcm16 = source): Pcm16 => finish(speedSteps(input, { rate, preservePitch }));

/** Median measured voice pitch (Hz). */
function pitch(p: Pcm16): number {
  const voiced = [...analyseTrack(p).pitchHz].filter((hz) => hz > 0).sort((a, b) => a - b);
  return voiced[Math.floor(voiced.length / 2)];
}

/** Seconds at which sound starts after at least 0.2 s of silence. */
function starts(x: Int16Array): number[] {
  const loud = Array.from({ length: Math.floor(x.length / 48) }, (_v, k) => rmsDb(x, k * 48, k * 48 + 48) > -45);
  return loud.flatMap((on, k) => (on && k > 200 && !loud.slice(k - 200, k).includes(true) ? [k / 1000] : []));
}

describe('speed', () => {
  test('1× returns the audio untouched, with or without Preserve pitch', () => {
    expect(at(1, true)).toBe(source);
    expect(at(1, false)).toBe(source);
  });

  test('settings are validated', () => {
    expect(parseSpeed(undefined)).toEqual({ rate: 1, preservePitch: true });
    expect(parseSpeed({ rate: 9, preservePitch: false })).toEqual({ rate: 2, preservePitch: false });
    expect(parseSpeed({ rate: 0 }).rate).toBe(0.5);
    expect(parseSpeed({ rate: 1.23456 }).rate).toBe(1.23);
    expect(parseSpeed({ rate: 'fast' }).rate).toBe(1);
  });

  for (const rate of [0.5, 0.75, 1.25, 1.5, 2]) {
    for (const preservePitch of [true, false]) {
      test(`${rate}× with Preserve pitch ${preservePitch ? 'on' : 'off'}: length, pitch, timing and level`, () => {
        const out = at(rate, preservePitch);
        const length = source.channels[0].length;
        expect(out.channels[0].length).toBe(lengthAtSpeed(length, rate));
        expect(pitch(out) / (preservePitch ? 140 : 140 * rate)).toBeGreaterThan(0.98);
        expect(pitch(out) / (preservePitch ? 140 : 140 * rate)).toBeLessThan(1.02);
        const [a, b] = [starts(source.channels[0]), starts(out.channels[0])];
        expect(b).toHaveLength(a.length);
        a.forEach((t, i) => expect(Math.abs(b[i] - t / rate)).toBeLessThan(0.01 / rate + 0.004));
        const level = (x: Int16Array, from: number, to: number): number => rmsDb(x, Math.round(from * RATE), Math.round(to * RATE));
        expect(Math.abs(level(out.channels[0], 1 / rate, 2.5 / rate) - level(source.channels[0], 1, 2.5))).toBeLessThan(0.7);
      });
    }
  }

  test('time-stretching a steady tone leaves no clicks', () => {
    const tone = toPcm(new Float32Array(3 * RATE).map((_v, i) => 0.3 * Math.sin((2 * Math.PI * 200 * i) / RATE)));
    const jump = (x: Int16Array): number => x.reduce((m, v, i) => (i > 0 ? Math.max(m, Math.abs(v - x[i - 1])) : 0), 0);
    for (const rate of [0.75, 1.5]) expect(jump(at(rate, true, tone).channels[0])).toBeLessThan(jump(tone.channels[0]) * 1.15);
  });

  test('speeding up without Preserve pitch does not fold high sounds back down (no aliasing)', () => {
    const tone = toPcm(new Float32Array(RATE).map((_v, i) => 0.3 * Math.sin((2 * Math.PI * 18000 * i) / RATE)));
    expect(rmsDb(at(2, false, tone).channels[0], 2000, 20000)).toBeLessThan(-70);
  });

  test('both stereo channels move together', () => {
    const mono = source.channels[0];
    const { channels } = at(1.5, true, { ...source, channels: [mono, mono.map((v) => v >> 1)] });
    expect(channels[0].reduce((m, v, i) => Math.max(m, Math.abs((v >> 1) - channels[1][i])), 0)).toBeLessThanOrEqual(2);
  });

  test('cuts stay on the same source audio, and the radio effect runs after the speed', () => {
    const clips = [{ start: 0, end: 2 * RATE }, { start: 4 * RATE, end: 5 * RATE }];
    const speed = { rate: 1.5, preservePitch: true };
    const off = { enabled: false, strength: 100 };
    const edited = renderTrack(source, clips, off);
    const fast = renderTrack(source, clips, off, speed);
    expect(fast.channels[0].length).toBe(2 * RATE);
    expect(fast).toEqual(at(1.5, true, edited));
    const everything = [{ start: 0, end: fast.channels[0].length }];
    expect(renderTrack(source, clips, { ...off, enabled: true }, speed)).toEqual(renderTrack(fast, everything, { ...off, enabled: true }));
  });
});
