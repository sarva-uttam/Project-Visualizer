// Playback speed of the edited recording, 0.5× to 2×. It runs after the edit
// and before the radio effect, so cuts stay where they are in the source and
// the effect's tone is the same at every speed.
//
//   Preserve pitch on   time-stretching (WSOLA): short overlapping pieces are
//                       laid closer together or further apart, each moved by up
//                       to 10 ms so it lines up with the one before it
//   Preserve pitch off  resampling, like a tape played faster or slower
//
// Both follow the same straight time line: what sounds at second t of the edit
// sounds at second t / rate afterwards, with no drift. Time-stretching may pick
// its source up to 10 ms off, which is at most 20 ms (at 0.5×) in the result.
import { clamp } from './math.ts';
import { INT16_SCALE, type Pcm16 } from './wav.ts';

export interface SpeedSettings {
  /** 0.5 to 2, in steps of 0.01. */
  readonly rate: number;
  readonly preservePitch: boolean;
}

export const DEFAULT_SPEED: SpeedSettings = { rate: 1, preservePitch: true };
export const SPEED_LIMITS = [0.5, 2] as const;
/** Rates are whole hundredths, so the resampler needs at most 100 filter phases. */
const RATE_STEPS = 100;

export function parseSpeed(input: unknown): SpeedSettings {
  const s = (input ?? {}) as Record<string, unknown>;
  const rate = typeof s.rate === 'number' && Number.isFinite(s.rate) ? Math.round(clamp(s.rate, ...SPEED_LIMITS) * RATE_STEPS) / RATE_STEPS : DEFAULT_SPEED.rate;
  return { rate, preservePitch: s.preservePitch !== false };
}

/** Length in samples of `length` samples played at `rate`. */
export const lengthAtSpeed = (length: number, rate: number): number => Math.round(length / rate);

/** Applies the speed in short steps, so a worker can drop it halfway when a newer setting arrives. */
export function* speedSteps(input: Pcm16, speed: SpeedSettings): Generator<void, Pcm16> {
  if (speed.rate === 1) return input;
  return speed.preservePitch ? yield* stretch(input, speed.rate) : yield* resample(input, speed.rate);
}

const toSample = (v: number): number => clamp(Math.round(v), -INT16_SCALE, INT16_SCALE - 1);

// ---------- Preserve pitch off: resampling ----------

/** Zero crossings of the filter on each side; more = sharper cut-off. */
const SINC_CROSSINGS = 12;
/** Keeps the filter's slope below the highest frequency the result can hold. */
const SINC_CUTOFF = 0.94;
const RESAMPLE_BLOCK = 480_000;

function* resample(input: Pcm16, rate: number): Generator<void, Pcm16> {
  const length = lengthAtSpeed(input.channels[0].length, rate);
  const step = Math.round(rate * RATE_STEPS);
  const { filters, reach } = sincFilters(rate);
  const channels = input.channels.map(() => new Int16Array(length));
  for (let from = 0; from < length; from += RESAMPLE_BLOCK) {
    const to = Math.min(length, from + RESAMPLE_BLOCK);
    input.channels.forEach((source, c) => {
      const out = channels[c];
      for (let i = from; i < to; i++) {
        const position = i * step;
        const filter = filters[position % RATE_STEPS];
        const first = Math.floor(position / RATE_STEPS) - reach + 1;
        const last = Math.min(filter.length, source.length - first);
        let sum = 0;
        for (let j = Math.max(0, -first); j < last; j++) sum += source[first + j] * filter[j];
        out[i] = toSample(sum);
      }
    });
    yield;
  }
  return { sampleRate: input.sampleRate, channels };
}

/** One windowed-sinc low-pass per possible position between two samples. */
function sincFilters(rate: number): { filters: Float64Array[]; reach: number } {
  const cutoff = Math.min(1, 1 / rate) * SINC_CUTOFF;
  const reach = Math.ceil(SINC_CROSSINGS / cutoff);
  const filters = Array.from({ length: RATE_STEPS }, (_v, phase) => {
    const raw = Float64Array.from({ length: 2 * reach }, (_w, j) => {
      const x = j - reach + 1 - phase / RATE_STEPS;
      const window = Math.abs(x) >= reach ? 0 : 0.42 + 0.5 * Math.cos((Math.PI * x) / reach) + 0.08 * Math.cos((2 * Math.PI * x) / reach);
      return window * (x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x));
    });
    const total = raw.reduce((a, b) => a + b, 0);
    return raw.map((v) => v / total);
  });
  return { filters, reach };
}

// ---------- Preserve pitch on: time-stretching ----------

const HOP = 720; // 15 ms between pieces; each piece is 30 ms long
const SEARCH = 480; // ±10 ms, enough to line up voices down to 50 Hz
const COARSE = 8; // the search starts on a copy at 1/8 of the sample rate
const STEP_HOPS = 400; // 6 s of audio per step
const SILENT_ENERGY = 1; // mean square, in 16-bit units
const END_FADE = 240; // 5 ms, in case the last piece stops mid-sound

const RISE = Float32Array.from({ length: HOP }, (_v, i) => 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / HOP));

function* stretch(input: Pcm16, rate: number): Generator<void, Pcm16> {
  const length = lengthAtSpeed(input.channels[0].length, rate);
  const mono = mixDown(input.channels);
  const coarse = shrink(mono);
  const channels = input.channels.map(() => new Int16Array(length));
  // `centre` is the input position of the middle of the previous piece.
  let centre = 0;
  for (let hop = 1; (hop - 1) * HOP < length; hop++) {
    const next = bestMatch(mono, coarse, centre, Math.round(hop * HOP * rate));
    input.channels.forEach((source, c) => overlap(source, channels[c], (hop - 1) * HOP, centre, next - HOP));
    centre = next;
    if (hop % STEP_HOPS === 0) yield;
  }
  for (const ch of channels) for (let i = 0; i < Math.min(END_FADE, length); i++) ch[length - 1 - i] = Math.round((ch[length - 1 - i] * i) / END_FADE);
  return { sampleRate: input.sampleRate, channels };
}

/** Writes one hop: the piece starting at `from` fades into the piece starting at `to`. */
function overlap(source: Int16Array, out: Int16Array, at: number, from: number, to: number): void {
  const n = Math.min(HOP, out.length - at);
  if (from === to) {
    out.set(source.subarray(from, from + n), at); // past the end of the source it stays silent
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = source[from + i] ?? 0;
    const b = source[to + i] ?? 0;
    out[at + i] = Math.round(a + (b - a) * RISE[i]);
  }
}

/** Position near `target` whose lead-in looks most like what naturally follows `centre`. */
function bestMatch(mono: Float32Array, coarse: Float32Array, centre: number, target: number): number {
  const natural = centre + HOP;
  if (Math.abs(natural - target) <= SEARCH) return natural; // simply carry on: no seam at all
  const wide = search(coarse, Math.round(centre / COARSE), Math.round((target - HOP) / COARSE), HOP / COARSE, SEARCH / COARSE, 1);
  const rough = target + wide * COARSE;
  const exact = rough + search(mono, centre, rough - HOP, HOP, COARSE, 2);
  return clamp(exact, target - SEARCH, target + SEARCH);
}

/** Shift (−range..range) of the passage at `candidate` that correlates best with the passage at `reference`; 0 in silence. */
function search(x: Float32Array, reference: number, candidate: number, size: number, range: number, stride: number): number {
  let best = 0;
  let bestScore = 0;
  for (let shift = -range; shift <= range; shift++) {
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < size; i += stride) {
      const b = x[candidate + shift + i] ?? 0;
      dot += (x[reference + i] ?? 0) * b;
      energy += b * b;
    }
    const score = energy > (SILENT_ENERGY * size) / stride ? dot / Math.sqrt(energy) : 0;
    if (score > bestScore) {
      best = shift;
      bestScore = score;
    }
  }
  return best;
}

function mixDown(channels: readonly Int16Array[]): Float32Array {
  const out = Float32Array.from(channels[0]);
  for (const ch of channels.slice(1)) for (let i = 0; i < out.length; i++) out[i] += ch[i];
  return out;
}

function shrink(x: Float32Array): Float32Array {
  const out = new Float32Array(Math.ceil(x.length / COARSE));
  for (let i = 0; i < x.length; i++) out[Math.floor(i / COARSE)] += x[i] / COARSE;
  return out;
}
