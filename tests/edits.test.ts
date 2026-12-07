import { describe, expect, test } from 'vitest';
import { commit, cutRange, mergeContiguous, newHistory, parseClips, placeClips, redo, splitAt, trimClip, undo, type Clip } from '../src/shared/edits.ts';
import { JOIN_FADE_SAMPLES, renderEdit } from '../src/shared/render-edit.ts';
import type { Pcm16 } from '../src/shared/wav.ts';

const S = 48000;
const whole: readonly Clip[] = [{ id: 'a', start: 0, end: 10 * S }];
let n = 0;
const id = (): string => `n${++n}`;
const ranges = (clips: readonly Clip[]): number[][] => clips.map((c) => [c.start / S, c.end / S]);

describe('edit list', () => {
  test('split divides one clip in two without changing what plays', () => {
    const split = splitAt(whole, 4 * S, 'b');
    expect(ranges(split)).toEqual([[0, 4], [4, 10]]);
    expect(mergeContiguous(split)).toEqual([{ start: 0, end: 10 * S }]);
    expect(whole).toHaveLength(1);
  });

  test('split refuses slivers at a clip edge', () => {
    expect(splitAt(whole, 100, 'b')).toBe(whole);
    expect(splitAt(whole, 10 * S - 100, 'b')).toBe(whole);
  });

  test('cut removes the range and closes the gap, also across several clips and right to left', () => {
    const cut = cutRange(whole, 3 * S, 5 * S, id);
    expect(ranges(cut)).toEqual([[0, 3], [5, 10]]);
    expect(placeClips(cut)[1].at).toBe(3 * S);
    // Edited 2–4 s is source 2–3 and 5–6.
    expect(ranges(cutRange(cut, 4 * S, 2 * S, id))).toEqual([[0, 2], [6, 10]]);
    const three = splitAt(splitAt(whole, 3 * S, 'b'), 6 * S, 'c');
    expect(ranges(cutRange(three, 3 * S, 6 * S, id))).toEqual([[0, 3], [6, 10]]);
    expect(new Set(cutRange(three, 1 * S, 2 * S, id).map((c) => c.id)).size).toBe(4);
  });

  test('cut never removes everything, and an empty selection does nothing', () => {
    expect(cutRange(whole, 0, 10 * S, id)).toBe(whole);
    expect(cutRange(whole, 5, 5, id)).toBe(whole);
    expect(ranges(cutRange(whole, 5 * S, 10 * S - 3, id))).toEqual([[0, 5]]); // no 3-sample leftover
  });

  test('trim shortens either end, can restore it, and never plays audio twice', () => {
    const cut = cutRange(whole, 4 * S, 6 * S, id);
    const [left, right] = cut;
    expect(ranges(trimClip(cut, left.id, 'end', 3 * S, 10 * S))).toEqual([[0, 3], [6, 10]]);
    expect(ranges(trimClip(cut, right.id, 'start', 7 * S, 10 * S))).toEqual([[0, 4], [7, 10]]);
    expect(ranges(trimClip(cut, left.id, 'end', 9 * S, 10 * S))).toEqual([[0, 6], [6, 10]]);
    expect(ranges(trimClip(cut, left.id, 'start', -5, 10 * S))).toEqual([[0, 4], [6, 10]]);
    expect(trimClip(cut, left.id, 'start', 20 * S, 10 * S)[0].end).toBeGreaterThan(trimClip(cut, left.id, 'start', 20 * S, 10 * S)[0].start);
  });

  test('undo and redo walk the history; a new edit drops the redo steps', () => {
    const one = commit(newHistory(whole), splitAt(whole, 4 * S, 'b'));
    const two = commit(one, cutRange(one.present, 1 * S, 2 * S, id));
    expect(undo(two).present).toBe(one.present);
    expect(undo(undo(two)).present).toBe(whole);
    expect(redo(undo(two)).present).toBe(two.present);
    expect(commit(undo(two), whole).future).toEqual([]);
    const start = newHistory(whole);
    expect(undo(start)).toBe(start);
    expect(redo(start)).toBe(start);
    expect(commit(start, whole)).toBe(start);
  });

  test('untrusted edit lists are validated', () => {
    expect(parseClips(undefined, 5 * S)).toEqual([{ start: 0, end: 5 * S }]);
    expect(parseClips([{ start: 0, end: S }, { start: 2 * S, end: 3 * S }], 5 * S)).toHaveLength(2);
    for (const bad of ['x', [], [null], [{ start: 0.5, end: S }], [{ start: S, end: S }], [{ start: 0, end: 6 * S }], [{ start: 0, end: 2 * S }, { start: S, end: 3 * S }], [{ start: 0, end: 100 }]]) {
      expect(() => parseClips(bad, 5 * S)).toThrow();
    }
  });
});

describe('rendering the edit', () => {
  const tone: Pcm16 = { sampleRate: S, channels: [Int16Array.from({ length: 2 * S }, (_v, i) => Math.round(12000 * Math.sin((2 * Math.PI * 220 * i) / S)))] };
  const biggestStep = (x: Int16Array, from: number, to: number): number => {
    let step = 0;
    for (let i = from; i < to; i++) step = Math.max(step, Math.abs(x[i] - x[i - 1]));
    return step;
  };

  test('no edit and pure splits return the recording itself', () => {
    expect(renderEdit(tone, [{ start: 0, end: 2 * S }])).toBe(tone);
    expect(renderEdit(tone, [{ start: 0, end: S }, { start: S, end: 2 * S }])).toBe(tone);
  });

  test('a cut joins without a click, keeps the exact length and leaves the rest bit for bit', () => {
    // Join a positive peak of the tone to a negative one: the worst case.
    const a = Math.round(S * (100.25 / 220));
    const b = Math.round(S * (200.75 / 220));
    const [out] = renderEdit(tone, [{ start: 0, end: a }, { start: b, end: 2 * S }]).channels;
    const [src] = tone.channels;
    expect(out.length).toBe(a + 2 * S - b);
    expect(Math.abs(src[b] - src[a - 1])).toBeGreaterThan(20000); // a hard cut would jump this far
    expect(biggestStep(out, a - 400, a + 400)).toBeLessThan(1.3 * biggestStep(src, 1, 2000));
    expect(out.subarray(0, a - JOIN_FADE_SAMPLES)).toEqual(src.subarray(0, a - JOIN_FADE_SAMPLES));
    expect(out.subarray(a + JOIN_FADE_SAMPLES)).toEqual(src.subarray(b + JOIN_FADE_SAMPLES));
  });

  test('trimmed outer ends fade in and out instead of starting mid-wave', () => {
    const a = Math.round(S * (100.25 / 220));
    const [out] = renderEdit(tone, [{ start: a, end: 2 * S - a }]).channels;
    expect(Math.abs(out[0])).toBeLessThan(50);
    expect(Math.abs(out[out.length - 1])).toBeLessThan(50);
  });
});
