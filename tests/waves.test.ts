import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { analyseTrack, renderTrack } from '../src/shared/track.ts';
import { valueAt, type VisualData } from '../src/shared/visual.ts';
import { waveShape } from '../src/shared/waves.ts';
import { hiss, noise, silence, toPcm, voice } from './voice.ts';

const POINTS = 260;
const MAIN = 6; // index of the centre line
const main = (v: VisualData, t: number): Float32Array => waveShape(v, t, POINTS)[MAIN];
const height = (curve: Float32Array): number => curve.reduce((m, y) => Math.max(m, Math.abs(y)), 0);
/** Average height over a stretch, so one moment of the wave's travel does not decide. */
const tallness = (v: VisualData, from: number, to: number): number => {
  let sum = 0;
  for (let i = 0; i < 20; i++) sum += height(main(v, from + ((to - from) * i) / 20)) / 20;
  return sum;
};
const bends = (curve: Float32Array): number => curve.reduce((n, y, i) => (i > 1 && (y - curve[i - 1]) * (curve[i - 1] - curve[i - 2]) < 0 ? n + 1 : n), 0);
/** Times the main line crosses the centre, averaged over a stretch: how tightly the waves are spaced. */
const crossings = (v: VisualData, from: number, to: number): number =>
  Array.from({ length: 20 }, (_x, i) => main(v, from + ((to - from) * i) / 20).reduce((n, y, j, c) => (j > 0 && y * c[j - 1] < 0 ? n + 1 : n), 0)).reduce((a, b) => a + b, 0) / 20;
const averageBends = (v: VisualData, from: number, to: number): number => Array.from({ length: 10 }, (_x, i) => bends(main(v, from + ((to - from) * i) / 10))).reduce((a, b) => a + b, 0) / 10;

describe('radio waves follow the audio', () => {
  test('silence is exactly flat and nothing travels during it', () => {
    const v = analyseTrack(toPcm(voice(120, 0.2, 2), silence(3), voice(120, 0.2, 1)));
    expect(height(main(v, 1))).toBeGreaterThan(0.2);
    for (const t of [3.5, 4, 4.5]) for (const curve of waveShape(v, t, POINTS)) expect(height(curve)).toBe(0);
    expect(valueAt(v.phase, 3.5)).toBe(valueAt(v.phase, 4.5));
    expect(height(main(analyseTrack(toPcm(silence(2))), 1))).toBe(0);
  });

  test('a pause with room noise is flat too, with and without the radio effect', () => {
    const room = noise(5);
    const recording = toPcm(voice(120, 0.2, 3), silence(3), voice(120, 0.2, 2));
    const noisy = { ...recording, channels: [recording.channels[0].map((x) => x + Math.round(room() * 20))] };
    for (const enabled of [false, true]) {
      const v = analyseTrack(renderTrack(noisy, [{ start: 0, end: noisy.channels[0].length }], { enabled, strength: 100 }));
      expect(height(main(v, 5))).toBeLessThan(0.01);
    }
  });

  test('louder speech makes taller waves', () => {
    const v = analyseTrack(toPcm(voice(120, 0.25, 3), voice(120, 0.06, 3)));
    expect(tallness(v, 1, 2.8)).toBeGreaterThan(1.5 * tallness(v, 4, 5.8));
  });

  test('a higher voice packs the waves tighter', () => {
    const v = analyseTrack(toPcm(voice(110, 0.2, 2), voice(220, 0.2, 2)));
    expect(v.pitchHz[100]).toBeCloseTo(110, -1);
    expect(v.pitchHz[300]).toBeCloseTo(220, -1);
    expect(2 ** (valueAt(v.pitch, 3) - valueAt(v.pitch, 1))).toBeCloseTo(2, 1);
    expect(crossings(v, 2.6, 3.8)).toBeGreaterThan(1.4 * crossings(v, 0.6, 1.8));
  });

  test('an S has no pitch but still registers, as fine ripple', () => {
    const v = analyseTrack(toPcm(voice(120, 0.2, 2), hiss(0.25, 1), voice(120, 0.2, 1), silence(1)));
    expect(v.pitchHz[250]).toBe(0);
    expect(valueAt(v.bands[2], 2.5)).toBeGreaterThan(0.6);
    expect(tallness(v, 2.4, 2.9)).toBeGreaterThan(0.1);
    expect(averageBends(v, 2.4, 2.9)).toBeGreaterThan(1.5 * averageBends(v, 1, 1.8));
  });

  test('a sudden consonant spreads the layers', () => {
    const v = analyseTrack(toPcm(voice(120, 0.2, 1), silence(0.15), hiss(0.2, 0.03), voice(120, 0.2, 1)));
    expect(valueAt(v.onset, 1.17)).toBeGreaterThan(valueAt(v.onset, 0.8) + 0.3);
  });

  test('the same time always gives the same shape, and the sides stay on the line', () => {
    const v = analyseTrack(toPcm(voice(130, 0.3, 2)));
    const first = waveShape(v, 1.234, POINTS);
    waveShape(v, 0.2, POINTS);
    expect(waveShape(v, 1.234, POINTS)).toEqual(first);
    for (const curve of first) {
      expect(curve[0]).toBe(0);
      expect(curve[POINTS]).toBe(0);
      expect(height(curve)).toBeLessThanOrEqual(1);
    }
    expect(waveShape(v, 99, POINTS)).toEqual(waveShape(v, v.duration, POINTS));
    expect(height(waveShape(null, 1, POINTS)[MAIN])).toBe(0);
  });

  test('nothing in the drawing path uses a clock or random numbers', () => {
    for (const file of ['visual', 'waves', 'draw', 'track', 'radio']) {
      expect(readFileSync(`src/shared/${file}.ts`, 'utf8')).not.toMatch(/Math\.random|Date\.now|performance\.now|requestAnimationFrame/);
    }
  });

  test('sound is seen within two video frames', () => {
    const v = analyseTrack(toPcm(silence(1), voice(150, 0.3, 1)));
    expect(height(main(v, 1 + 2 / 30))).toBeGreaterThan(0.06);
  });
});
