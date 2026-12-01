import { describe, expect, test } from 'vitest';
import {
  CROSSFADE_SECONDS,
  LIMITER_CEILING,
  activeRms,
  blendContributions,
  estimateF0,
  fitLength,
  limitPeaks,
  matchGain,
} from '../server/audio/dsp.ts';

const SR = 48000;
const tone = (hz: number, seconds: number, amp = 0.3): Float32Array =>
  new Float32Array(Math.round(SR * seconds)).map((_v, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));

describe('estimateF0', () => {
  test.each([90, 120, 200, 300])('finds a %d Hz harmonic tone', (hz) => {
    const x = tone(hz, 1).map((v, i) => v + 0.15 * Math.sin((2 * Math.PI * 2 * hz * i) / SR));
    const f0 = estimateF0(x, SR, [[0, 1]])!;
    expect(Math.abs(f0 - hz) / hz).toBeLessThan(0.02);
  });

  test('returns null for silence', () => {
    expect(estimateF0(new Float32Array(SR), SR, [[0, 1]])).toBeNull();
  });
});

describe('levels', () => {
  test('activeRms ignores silent frames', () => {
    const x = new Float32Array(SR);
    x.set(tone(200, 0.5, 0.5));
    expect(activeRms(x, 0, SR, SR)).toBeCloseTo(0.5 / Math.SQRT2, 2);
  });

  test('matchGain is bounded so it can never cause a big jump', () => {
    expect(matchGain(0.1, 0.05)).toBe(2);
    expect(matchGain(0.1, 0.5)).toBe(0.5);
    expect(matchGain(0.1, 0.1)).toBe(1);
    expect(matchGain(0, 0.1)).toBe(1);
  });
});

describe('limitPeaks', () => {
  test('keeps every sample at or below the ceiling', () => {
    const [y] = limitPeaks([tone(100, 0.5, 1.6)], SR);
    expect(Math.max(...Array.from(y, Math.abs))).toBeLessThanOrEqual(LIMITER_CEILING + 1e-6);
  });

  test('leaves audio below the ceiling bit-identical', () => {
    const x = tone(100, 0.2, 0.5);
    expect(limitPeaks([x], SR)[0]).toEqual(x);
  });

  test('does not shift timing (length and signs unchanged)', () => {
    const x = tone(50, 0.2, 1.5);
    const [y] = limitPeaks([x], SR);
    expect(y.length).toBe(x.length);
    for (let i = 0; i < x.length; i += 97) expect(Math.sign(y[i])).toBe(Math.sign(x[i]));
  });
});

describe('blendContributions', () => {
  const original = [new Float32Array(SR).fill(0.1)];
  const processed = (start: number, end: number, value: number) => ({
    channels: [new Float32Array(end - start + 2000).fill(value)],
    sliceStart: start - 1000,
    start,
    end,
  });

  test('outside the turns the original is untouched; inside it is fully processed', () => {
    const [out] = blendContributions(original, [processed(10000, 20000, 0.5)], SR);
    expect(out[5000]).toBe(Math.fround(0.1));
    expect(out[30000]).toBe(Math.fround(0.1));
    expect(out[15000]).toBeCloseTo(0.5, 6);
  });

  test('crossfades smoothly at the boundary (no step bigger than the ramp allows)', () => {
    const [out] = blendContributions(original, [processed(10000, 20000, 0.5)], SR);
    const fade = CROSSFADE_SECONDS * SR;
    let maxStep = 0;
    for (let i = 9000; i < 11000; i++) maxStep = Math.max(maxStep, Math.abs(out[i + 1] - out[i]));
    expect(maxStep).toBeLessThanOrEqual(0.4 / fade + 1e-6);
  });

  test('adjacent turns hand over without the original leaking in', () => {
    const [out] = blendContributions(original, [processed(10000, 20000, 0.5), processed(20000, 30000, 0.5)], SR);
    for (let i = 19000; i < 21000; i++) expect(out[i]).toBeCloseTo(0.5, 5);
  });

  test('fitLength pads or trims to the exact length', () => {
    expect(fitLength([new Float32Array(10)], 12)[0].length).toBe(12);
    expect(fitLength([new Float32Array(10)], 8)[0].length).toBe(8);
  });
});
