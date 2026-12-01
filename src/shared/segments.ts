// Speaker turns on the timeline. All operations are pure and return new arrays.
// Invariant: segments are sorted by start and never overlap each other.

export interface Segment {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  /** null = unassigned (always left in the original voice). */
  readonly speakerId: string | null;
  /** true = people talk over each other here; keep the original audio. */
  readonly overlap: boolean;
}

export const MIN_SEGMENT_SECONDS = 0.1;

export function sortSegments(segments: readonly Segment[]): Segment[] {
  return [...segments].sort((a, b) => a.start - b.start);
}

export function segmentAt(segments: readonly Segment[], t: number): Segment | undefined {
  return segments.find((s) => t >= s.start && t < s.end);
}

/** The free interval (between neighbouring segments) that contains time t. */
function freeGapAround(segments: readonly Segment[], t: number, duration: number, ignoreId?: string): [number, number] {
  let lo = 0;
  let hi = duration;
  for (const s of segments) {
    if (s.id === ignoreId) continue;
    if (s.end <= t) lo = Math.max(lo, s.end);
    if (s.start >= t) hi = Math.min(hi, s.start);
  }
  return [lo, hi];
}

/**
 * Adds a turn covering [start, end]. The range is clipped so it never overlaps
 * existing turns. Returns the input unchanged if the result would be too short
 * or if `start` falls inside an existing turn.
 */
export function addSegment(
  segments: readonly Segment[],
  range: { id: string; start: number; end: number; speakerId: string | null },
  duration: number,
): Segment[] {
  const a = clamp(Math.min(range.start, range.end), 0, duration);
  const b = clamp(Math.max(range.start, range.end), 0, duration);
  if (segmentAt(segments, a)) return [...segments];
  const [lo, hi] = freeGapAround(segments, a, duration);
  const start = Math.max(a, lo);
  const end = Math.min(b, hi);
  if (end - start < MIN_SEGMENT_SECONDS) return [...segments];
  return sortSegments([...segments, { id: range.id, start, end, speakerId: range.speakerId, overlap: false }]);
}

/** Splits a turn at time `at`; the right half gets `newId` and keeps the same speaker. */
export function splitSegment(segments: readonly Segment[], id: string, at: number, newId: string): Segment[] {
  const target = segments.find((s) => s.id === id);
  if (!target) return [...segments];
  if (at - target.start < MIN_SEGMENT_SECONDS || target.end - at < MIN_SEGMENT_SECONDS) return [...segments];
  const left: Segment = { ...target, end: at };
  const right: Segment = { ...target, id: newId, start: at };
  return sortSegments([...segments.filter((s) => s.id !== id), left, right]);
}

/** Moves a turn's boundaries, clamped to its neighbours and the recording length. */
export function setSegmentBounds(
  segments: readonly Segment[],
  id: string,
  bounds: { start?: number; end?: number },
  duration: number,
): Segment[] {
  const target = segments.find((s) => s.id === id);
  if (!target) return [...segments];
  const [lo, hi] = freeGapAround(segments, (target.start + target.end) / 2, duration, id);
  let start = clamp(bounds.start ?? target.start, lo, hi);
  let end = clamp(bounds.end ?? target.end, lo, hi);
  if (end - start < MIN_SEGMENT_SECONDS) {
    if (bounds.start !== undefined && bounds.end === undefined) start = end - MIN_SEGMENT_SECONDS;
    else end = start + MIN_SEGMENT_SECONDS;
    if (start < lo || end > hi) return [...segments];
  }
  return sortSegments(segments.map((s) => (s.id === id ? { ...s, start, end } : s)));
}

export function assignSpeaker(segments: readonly Segment[], id: string, speakerId: string | null): Segment[] {
  return segments.map((s) => (s.id === id ? { ...s, speakerId } : s));
}

export function setOverlap(segments: readonly Segment[], id: string, overlap: boolean): Segment[] {
  return segments.map((s) => (s.id === id ? { ...s, overlap } : s));
}

export function deleteSegment(segments: readonly Segment[], id: string): Segment[] {
  return segments.filter((s) => s.id !== id);
}

/** Turns of a removed speaker become unassigned (original voice). */
export function unassignSpeaker(segments: readonly Segment[], speakerId: string): Segment[] {
  return segments.map((s) => (s.speakerId === speakerId ? { ...s, speakerId: null } : s));
}

/** Validates untrusted segment data (e.g. from an HTTP request). */
export function parseSegments(input: unknown, duration: number): Segment[] {
  if (!Array.isArray(input)) throw new Error('segments must be an array');
  const parsed = input.map((raw, i): Segment => {
    const s = raw as Record<string, unknown>;
    const ok =
      typeof s?.id === 'string' &&
      typeof s.start === 'number' &&
      typeof s.end === 'number' &&
      Number.isFinite(s.start) &&
      Number.isFinite(s.end) &&
      (s.speakerId === null || typeof s.speakerId === 'string') &&
      typeof s.overlap === 'boolean';
    if (!ok) throw new Error(`segment ${i} is malformed`);
    const start = clamp(s.start as number, 0, duration);
    const end = clamp(s.end as number, 0, duration);
    if (end <= start) throw new Error(`segment ${i} has end before start`);
    return { id: s.id as string, start, end, speakerId: s.speakerId as string | null, overlap: s.overlap as boolean };
  });
  const sorted = sortSegments(parsed);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start < sorted[i - 1].end - 1e-6) throw new Error('segments overlap each other');
  }
  return sorted;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
