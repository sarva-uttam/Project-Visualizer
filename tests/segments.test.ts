import { describe, expect, test } from 'vitest';
import {
  addSegment,
  assignSpeaker,
  deleteSegment,
  parseSegments,
  segmentAt,
  setOverlap,
  setSegmentBounds,
  splitSegment,
  unassignSpeaker,
  type Segment,
} from '../src/shared/segments.ts';

const DURATION = 30;
const base: Segment[] = [
  { id: 'a', start: 1, end: 4, speakerId: 'host', overlap: false },
  { id: 'b', start: 6, end: 9, speakerId: 'g1', overlap: false },
];

describe('addSegment', () => {
  test('adds a turn in free space and keeps the list sorted', () => {
    const out = addSegment(base, { id: 'c', start: 4.5, end: 5.5, speakerId: 'g2' }, DURATION);
    expect(out.map((s) => s.id)).toEqual(['a', 'c', 'b']);
  });

  test('clips a new turn so it never overlaps a neighbour', () => {
    const out = addSegment(base, { id: 'c', start: 4.5, end: 8, speakerId: null }, DURATION);
    expect(out.find((s) => s.id === 'c')).toMatchObject({ start: 4.5, end: 6 });
  });

  test('accepts a range dragged right-to-left', () => {
    const out = addSegment([], { id: 'c', start: 8, end: 5, speakerId: null }, DURATION);
    expect(out[0]).toMatchObject({ start: 5, end: 8 });
  });

  test('ignores a start inside an existing turn or a too-short range', () => {
    expect(addSegment(base, { id: 'c', start: 2, end: 5, speakerId: null }, DURATION)).toHaveLength(2);
    expect(addSegment(base, { id: 'c', start: 10, end: 10.05, speakerId: null }, DURATION)).toHaveLength(2);
  });

  test('does not mutate the input array', () => {
    const copy = structuredClone(base);
    addSegment(base, { id: 'c', start: 10, end: 12, speakerId: null }, DURATION);
    expect(base).toEqual(copy);
  });
});

describe('splitSegment', () => {
  test('splits into two turns that keep the speaker', () => {
    const out = splitSegment(base, 'a', 2.5, 'a2');
    expect(out.slice(0, 2)).toEqual([
      { id: 'a', start: 1, end: 2.5, speakerId: 'host', overlap: false },
      { id: 'a2', start: 2.5, end: 4, speakerId: 'host', overlap: false },
    ]);
  });

  test('refuses splits that would create a sliver', () => {
    expect(splitSegment(base, 'a', 1.02, 'x')).toHaveLength(2);
  });
});

describe('setSegmentBounds', () => {
  test('moves a boundary', () => {
    expect(setSegmentBounds(base, 'a', { end: 3 }, DURATION)[0].end).toBe(3);
  });

  test('clamps to the neighbouring turn and the recording length', () => {
    expect(setSegmentBounds(base, 'a', { end: 7 }, DURATION)[0].end).toBe(6);
    expect(setSegmentBounds(base, 'b', { end: 99 }, DURATION)[1].end).toBe(DURATION);
    expect(setSegmentBounds(base, 'a', { start: -5 }, DURATION)[0].start).toBe(0);
  });

  test('keeps a minimum length when edges cross', () => {
    const out = setSegmentBounds(base, 'a', { start: 5 }, DURATION)[0];
    expect(out.end - out.start).toBeCloseTo(0.1, 6);
  });
});

describe('speaker assignment', () => {
  test('reassigns, flags overlap, unassigns and deletes', () => {
    let s = assignSpeaker(base, 'b', 'host');
    expect(s[1].speakerId).toBe('host');
    s = setOverlap(s, 'b', true);
    expect(s[1].overlap).toBe(true);
    s = unassignSpeaker(s, 'host');
    expect(s.every((x) => x.speakerId === null)).toBe(true);
    expect(deleteSegment(s, 'a').map((x) => x.id)).toEqual(['b']);
  });

  test('segmentAt finds the turn under the playhead', () => {
    expect(segmentAt(base, 7)?.id).toBe('b');
    expect(segmentAt(base, 5)).toBeUndefined();
  });
});

describe('parseSegments', () => {
  test('accepts valid data and clamps to the duration', () => {
    const out = parseSegments([{ id: 'x', start: 1, end: 99, speakerId: null, overlap: false }], 10);
    expect(out[0].end).toBe(10);
  });

  test.each([
    ['not an array', {}],
    ['missing fields', [{ id: 'x', start: 1 }]],
    ['end before start', [{ id: 'x', start: 5, end: 2, speakerId: null, overlap: false }]],
    ['overlapping turns', [
      { id: 'x', start: 1, end: 5, speakerId: null, overlap: false },
      { id: 'y', start: 4, end: 6, speakerId: null, overlap: false },
    ]],
    ['non-finite', [{ id: 'x', start: Number.NaN, end: 2, speakerId: null, overlap: false }]],
  ])('rejects %s', (_label, input) => {
    expect(() => parseSegments(input, 10)).toThrow();
  });
});
