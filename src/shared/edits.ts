// The edit list: which parts of the imported recording play, in order.
// Clips point into the source recording (in samples), so the source itself is
// never changed. Every operation is pure and returns a new list.
// Invariant: clips are in source order and never overlap.
import { clamp } from './math.ts';

export interface Clip {
  readonly id: string;
  /** First source sample of the clip. */
  readonly start: number;
  /** One past the last source sample. */
  readonly end: number;
}

export type ClipRange = Pick<Clip, 'start' | 'end'>;
export type ClipEdge = 'start' | 'end';

/** Shortest clip that splitting or trimming may leave (50 ms at 48 kHz). */
export const MIN_CLIP_SAMPLES = 2400;
/** The shortest edit that can be exported (0.5 s, the same as the shortest import). */
export const MIN_EDIT_SAMPLES = 24000;
/** A cut takes leftovers shorter than this with it (10 ms, the length of a join's crossfade). */
const MIN_PIECE_SAMPLES = 480;
const MAX_CLIPS = 5000;
const MAX_UNDO = 200;

export interface PlacedClip extends Clip {
  /** Position of the clip's first sample on the edited timeline. */
  readonly at: number;
}

export function editedLength(clips: readonly ClipRange[]): number {
  return clips.reduce((sum, c) => sum + c.end - c.start, 0);
}

export function placeClips(clips: readonly Clip[]): PlacedClip[] {
  let at = 0;
  return clips.map((c) => {
    const placed = { ...c, at };
    at += c.end - c.start;
    return placed;
  });
}

/** Splits the clip under `position` (edited samples) in two. Returns the same list if it is too close to an edge. */
export function splitAt(clips: readonly Clip[], position: number, newId: string): readonly Clip[] {
  const p = Math.round(position);
  const target = placeClips(clips).find((c) => p - c.at >= MIN_CLIP_SAMPLES && c.at + c.end - c.start - p >= MIN_CLIP_SAMPLES);
  if (!target) return clips;
  const cut = target.start + (p - target.at);
  return clips.flatMap((c) => (c.id === target.id ? [{ ...c, end: cut }, { id: newId, start: cut, end: c.end }] : [c]));
}

/** Removes [from, to) of the edited timeline and closes the gap. Returns the same list if too little would be left. */
export function cutRange(clips: readonly Clip[], from: number, to: number, newId: () => string): readonly Clip[] {
  const a = Math.round(Math.min(from, to));
  const b = Math.round(Math.max(from, to));
  const next = placeClips(clips).flatMap((c): Clip[] => {
    const length = c.end - c.start;
    const left = clamp(a - c.at, 0, length);
    const right = clamp(b - c.at, 0, length);
    if (left >= right) return [{ id: c.id, start: c.start, end: c.end }];
    const before: Clip = { id: c.id, start: c.start, end: c.start + left };
    const after: Clip = { id: left > 0 ? newId() : c.id, start: c.start + right, end: c.end };
    return [before, after].filter((piece) => piece.end - piece.start >= MIN_PIECE_SAMPLES);
  });
  if (editedLength(next) === editedLength(clips) || editedLength(next) < MIN_EDIT_SAMPLES) return clips;
  return next;
}

/** How far a clip edge may move in the source: never into a neighbour, so audio is never played twice. */
export function trimLimits(clips: readonly Clip[], id: string, edge: ClipEdge, sourceLength: number): readonly [number, number] {
  const i = clips.findIndex((c) => c.id === id);
  const c = clips[i];
  if (!c) return [0, 0];
  const spare = Math.max(0, editedLength(clips) - MIN_EDIT_SAMPLES);
  const shrink = Math.max(0, Math.min(spare, c.end - c.start - MIN_CLIP_SAMPLES));
  return edge === 'start' ? [clips[i - 1]?.end ?? 0, c.start + shrink] : [c.end - shrink, clips[i + 1]?.start ?? sourceLength];
}

/** Moves one end of a clip to a source position; later clips close up behind it. */
export function trimClip(clips: readonly Clip[], id: string, edge: ClipEdge, sourcePosition: number, sourceLength: number): readonly Clip[] {
  const target = clips.find((c) => c.id === id);
  if (!target) return clips;
  const position = clamp(Math.round(sourcePosition), ...trimLimits(clips, id, edge, sourceLength));
  if (position === target[edge]) return clips;
  return clips.map((c) => (c.id === id ? { ...c, [edge]: position } : c));
}

/** Joins clips that continue each other in the source. Splitting alone leaves this unchanged, so it never alters the sound. */
export function mergeContiguous(clips: readonly ClipRange[]): ClipRange[] {
  return clips.reduce<ClipRange[]>((out, c) => {
    const last = out[out.length - 1];
    return last && last.end === c.start ? [...out.slice(0, -1), { start: last.start, end: c.end }] : [...out, { start: c.start, end: c.end }];
  }, []);
}

/** Validates an untrusted edit list (from an HTTP request). Missing = the whole recording. */
export function parseClips(input: unknown, sourceLength: number): ClipRange[] {
  if (input === undefined || input === null) return [{ start: 0, end: sourceLength }];
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_CLIPS) throw new Error('The edit list is malformed.');
  let previous = 0;
  const clips = input.map((raw): ClipRange => {
    const { start, end } = (raw ?? {}) as Record<string, unknown>;
    const ok = Number.isInteger(start) && Number.isInteger(end) && (start as number) >= previous && (end as number) > (start as number) && (end as number) <= sourceLength;
    if (!ok) throw new Error('The edit list does not match this recording.');
    previous = end as number;
    return { start: start as number, end: end as number };
  });
  if (editedLength(clips) < Math.min(sourceLength, MIN_EDIT_SAMPLES)) throw new Error('The edited recording is too short (under half a second).');
  return clips;
}

// ---------- Undo / redo ----------

export interface EditHistory {
  readonly past: ReadonlyArray<readonly Clip[]>;
  readonly present: readonly Clip[];
  readonly future: ReadonlyArray<readonly Clip[]>;
}

export const newHistory = (present: readonly Clip[]): EditHistory => ({ past: [], present, future: [] });

export function commit(h: EditHistory, next: readonly Clip[]): EditHistory {
  return next === h.present ? h : { past: [...h.past, h.present].slice(-MAX_UNDO), present: next, future: [] };
}

export function undo(h: EditHistory): EditHistory {
  const previous = h.past[h.past.length - 1];
  return previous ? { past: h.past.slice(0, -1), present: previous, future: [h.present, ...h.future] } : h;
}

export function redo(h: EditHistory): EditHistory {
  const [next, ...rest] = h.future;
  return next ? { past: [...h.past, h.present], present: next, future: rest } : h;
}
