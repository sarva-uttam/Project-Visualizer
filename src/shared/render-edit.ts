// Turns the edit list into audio. Each cut is joined with a short crossfade
// that borrows a few milliseconds from the removed audio next to the cut, so
// there is no click and the length is exactly the sum of the clips. Parts
// that are not next to a cut are copied bit for bit.
import type { ClipRange } from './edits.ts';
import { editedLength, mergeContiguous } from './edits.ts';
import type { Pcm16 } from './wav.ts';

/** Half the crossfade, in samples (5 ms at 48 kHz): the fade runs this far to each side of the join. */
export const JOIN_FADE_SAMPLES = 240;

/** Raised cosine from just above 0 to just below 1 over n steps. */
const rise = (i: number, n: number): number => 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / n);

export function renderEdit(source: Pcm16, clips: readonly ClipRange[]): Pcm16 {
  const parts = mergeContiguous(clips);
  const sourceLength = source.channels[0].length;
  if (parts.length === 1 && parts[0].start === 0 && parts[0].end === sourceLength) return source;
  return { sampleRate: source.sampleRate, channels: source.channels.map((ch) => renderChannel(ch, parts)) };
}

function renderChannel(source: Int16Array, parts: readonly ClipRange[]): Int16Array {
  const out = new Int16Array(editedLength(parts));
  let at = 0;
  parts.forEach((part, i) => {
    out.set(source.subarray(part.start, part.end), at);
    const previous = parts[i - 1];
    if (previous) crossfade(out, at, source, previous, part);
    at += part.end - part.start;
  });
  fadeOuterEdges(out, parts, source.length);
  return out;
}

function crossfade(out: Int16Array, join: number, source: Int16Array, left: ClipRange, right: ClipRange): void {
  const h = Math.min(JOIN_FADE_SAMPLES, (left.end - left.start) >> 1, (right.end - right.start) >> 1);
  for (let i = 0; i < 2 * h; i++) {
    const g = rise(i, 2 * h);
    out[join - h + i] = Math.round(source[left.end - h + i] * (1 - g) + source[right.start - h + i] * g);
  }
}

/** A trimmed beginning or end starts or stops mid-sound, so it gets a short fade; untouched ends are left alone. */
function fadeOuterEdges(out: Int16Array, parts: readonly ClipRange[], sourceLength: number): void {
  const n = Math.min(JOIN_FADE_SAMPLES, out.length >> 1);
  const trimmedStart = parts[0].start > 0;
  const trimmedEnd = parts[parts.length - 1].end < sourceLength;
  for (let i = 0; i < n; i++) {
    if (trimmedStart) out[i] = Math.round(out[i] * rise(i, n));
    if (trimmedEnd) out[out.length - 1 - i] = Math.round(out[out.length - 1 - i] * rise(i, n));
  }
}
