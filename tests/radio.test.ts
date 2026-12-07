import { describe, expect, test } from 'vitest';
import { biquad, filterZeroPhase } from '../src/shared/dsp/biquad.ts';
import { integratedLoudness } from '../src/shared/dsp/loudness.ts';
import { parseRadio, radioMix, renderRadio } from '../src/shared/radio.ts';
import { analyseTrack, mixTracks, renderTrack } from '../src/shared/track.ts';
import type { Pcm16 } from '../src/shared/wav.ts';
import { RATE, noise, rmsDb, silence, toPcm, voice } from './voice.ts';

const room = noise(3);
const speech = toPcm(voice(120, 0.25, 4), silence(1.5), voice(120, 0.09, 4)).channels[0].map((v) => v + Math.round(room() * 8));
const source: Pcm16 = { sampleRate: RATE, channels: [speech] };
const whole = [{ start: 0, end: speech.length }];
const at = (strength: number): Pcm16 => renderTrack(source, whole, { enabled: true, strength });
const lufs = (p: Pcm16): number => integratedLoudness(p.channels, 1 / 32768);
const band = (p: Pcm16, lo: number, hi: number): number => {
  const x = Float32Array.from(p.channels[0], (v) => v / 32768);
  filterZeroPhase(x, x.length, [biquad('highpass', lo, RATE), biquad('lowpass', hi, RATE)]);
  return rmsDb(x, 0, x.length, 1);
};
const presence = (p: Pcm16): number => band(p, 2000, 5000) - band(p, 60, 250);

describe('loudness meter', () => {
  test('a 997 Hz sine at -20 dBFS peak reads -23 LUFS (BS.1770 reference)', () => {
    const sine = new Float32Array(RATE * 5).map((_v, i) => 0.1 * Math.sin((2 * Math.PI * 997 * i) / RATE));
    expect(integratedLoudness([sine])).toBeCloseTo(-23.0, 1);
    expect(integratedLoudness([silence(2)])).toBe(-Infinity);
  });
});

describe('radio effect', () => {
  test('off returns the edited original untouched', () => {
    expect(renderTrack(source, whole, { enabled: false, strength: 100 })).toBe(source);
  });

  test('strength runs from subtle to full and is validated', () => {
    expect(radioMix({ enabled: false, strength: 100 })).toBe(0);
    expect(radioMix({ enabled: true, strength: 1 })).toBeCloseTo(0.08, 6);
    expect(radioMix({ enabled: true, strength: 100 })).toBe(1);
    expect(parseRadio({ enabled: true, strength: 900 })).toEqual({ enabled: true, strength: 100 });
    expect(parseRadio({ enabled: 'yes', strength: 'x' })).toEqual({ enabled: false, strength: 50 });
    expect(parseRadio(undefined).enabled).toBe(false);
  });

  test('more strength means more presence, while loudness stays within 1 LU', () => {
    const levels = [source, at(1), at(50), at(100)];
    const p = levels.map(presence);
    expect(p[1]).toBeGreaterThan(p[0]);
    expect(p[1] - p[0]).toBeLessThan(2.5); // 1 is subtle
    expect(p[2]).toBeGreaterThan(p[1] + 1);
    expect(p[3]).toBeGreaterThan(p[0] + 4);
    for (const l of levels) expect(Math.abs(lufs(l) - lufs(source))).toBeLessThan(1);
  });

  test('quiet and loud passages move closer together, pauses stay quiet, peaks are limited', () => {
    const wet = at(100).channels[0];
    const gap = (x: Int16Array): number => rmsDb(x, RATE, 4 * RATE) - rmsDb(x, 6.5 * RATE, 9 * RATE);
    expect(gap(wet)).toBeLessThan(gap(speech) - 3);
    expect(rmsDb(wet, 4.5 * RATE, 5.3 * RATE)).toBeLessThan(rmsDb(wet, RATE, 4 * RATE) - 40);
    expect(wet.reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThan(32768 * 10 ** (-1.4 / 20));
  });

  test('timing and pitch are unchanged: best alignment is at zero delay and the pitch is the same', () => {
    const wet = at(100);
    const correlation = (lag: number): number => {
      let sum = 0;
      for (let i = 2 * RATE; i < 3 * RATE; i++) sum += speech[i] * wet.channels[0][i + lag];
      return sum;
    };
    const lags = Array.from({ length: 201 }, (_v, i) => i - 100);
    expect(Math.abs(lags.reduce((best, lag) => (correlation(lag) > correlation(best) ? lag : best), 0))).toBeLessThanOrEqual(2);
    const f0 = (p: Pcm16): number => analyseTrack(p).pitchHz[200];
    expect(f0(wet)).toBeCloseTo(f0(source), 0);
  });

  test('very quiet, very loud, silent and stereo recordings all work', () => {
    const quiet = { ...source, channels: [speech.map((v) => Math.round(v / 20))] };
    expect(Math.abs(lufs(renderRadio(quiet)) - lufs(quiet))).toBeLessThan(1);
    const hot = { ...source, channels: [speech.map((v) => Math.max(-32768, Math.min(32767, v * 5)))] };
    expect(renderRadio(hot).channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0)).toBeLessThan(32768 * 10 ** (-1.4 / 20));
    const none = toPcm(silence(2));
    expect(renderRadio(none)).toBe(none);
    const stereo = renderRadio({ ...source, channels: [speech, speech.map((v) => v >> 1)] });
    expect(rmsDb(stereo.channels[0]) - rmsDb(stereo.channels[1])).toBeCloseTo(6, 0); // the image does not shift
    expect(renderRadio(source)).toEqual(renderRadio(source));
  });

  test('blending is a straight mix of the two aligned tracks', () => {
    const a: Pcm16 = { sampleRate: RATE, channels: [Int16Array.from([100, -100])] };
    const b: Pcm16 = { sampleRate: RATE, channels: [Int16Array.from([300, 100])] };
    expect([...mixTracks(a, b, 0.25).channels[0]]).toEqual([150, -50]);
    expect(mixTracks(a, b, 0)).toBe(a);
    expect(mixTracks(a, b, 1)).toBe(b);
  });
});
