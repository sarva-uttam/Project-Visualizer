// Pure audio helpers: pitch estimation, level matching, limiting and
// crossfaded blending of processed turns back into the original recording.

export type Range = readonly [number, number]; // seconds

const F0_MIN_HZ = 60;
const F0_MAX_HZ = 400;
const F0_DECIMATE = 4;
const F0_FRAME_SECONDS = 0.04;
const F0_HOP_SECONDS = 0.02;
const F0_VOICING_THRESHOLD = 0.6;
const F0_SILENCE_DB = -45;
const F0_MAX_FRAMES = 3000; // ~60 s of frames; enough for a stable median
const ACTIVE_FRAME_SECONDS = 0.01;
const ACTIVE_GATE_DB = -50;

const dbToLinear = (db: number): number => 10 ** (db / 20);

/** Median fundamental frequency of the voiced frames inside `ranges`, or null. */
export function estimateF0(mono: Float32Array, sampleRate: number, ranges: readonly Range[]): number | null {
  const sr = sampleRate / F0_DECIMATE;
  const frame = Math.round(F0_FRAME_SECONDS * sr);
  const hop = Math.round(F0_HOP_SECONDS * sr);
  const minLag = Math.floor(sr / F0_MAX_HZ);
  const maxLag = Math.ceil(sr / F0_MIN_HZ);
  const starts: number[] = [];
  for (const [a, b] of ranges) {
    for (let t = a * sr; t + frame + maxLag < b * sr; t += hop) starts.push(Math.round(t));
  }
  const stride = Math.max(1, Math.ceil(starts.length / F0_MAX_FRAMES));
  const estimates: number[] = [];
  const buf = new Float32Array(frame + maxLag);
  for (let k = 0; k < starts.length; k += stride) {
    for (let i = 0; i < buf.length; i++) {
      let sum = 0;
      const base = (starts[k] + i) * F0_DECIMATE;
      for (let j = 0; j < F0_DECIMATE; j++) sum += mono[base + j] ?? 0;
      buf[i] = sum / F0_DECIMATE;
    }
    const f0 = frameF0(buf, frame, minLag, maxLag, sr);
    if (f0 !== null) estimates.push(f0);
  }
  if (estimates.length === 0) return null;
  estimates.sort((x, y) => x - y);
  return estimates[Math.floor(estimates.length / 2)];
}

function frameF0(buf: Float32Array, frame: number, minLag: number, maxLag: number, sr: number): number | null {
  let e0 = 0;
  for (let i = 0; i < frame; i++) e0 += buf[i] * buf[i];
  if (20 * Math.log10(Math.sqrt(e0 / frame) + 1e-12) < F0_SILENCE_DB) return null;
  const scores = new Float32Array(maxLag + 1);
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let r = 0;
    let el = 0;
    for (let i = 0; i < frame; i++) {
      r += buf[i] * buf[i + lag];
      el += buf[i + lag] * buf[i + lag];
    }
    scores[lag] = r / Math.sqrt(e0 * el + 1e-12);
    best = Math.max(best, scores[lag]);
  }
  if (best < F0_VOICING_THRESHOLD) return null;
  // Smallest lag that is a local peak close to the best score (avoids octave-down errors).
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const isPeak = scores[lag] >= scores[lag - 1] && scores[lag] >= scores[lag + 1];
    if (isPeak && scores[lag] >= 0.9 * best) {
      const a = scores[lag - 1];
      const b = scores[lag];
      const c = scores[lag + 1];
      const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
      return sr / (lag + shift);
    }
  }
  return null;
}

/** RMS of a sample range, counting only 10 ms frames above the silence gate. */
export function activeRms(x: Float32Array, start: number, end: number, sampleRate: number): number {
  const frame = Math.max(1, Math.round(ACTIVE_FRAME_SECONDS * sampleRate));
  const gate = dbToLinear(ACTIVE_GATE_DB);
  let sum = 0;
  let count = 0;
  for (let a = Math.max(0, start); a + frame <= Math.min(x.length, end); a += frame) {
    let s = 0;
    for (let i = a; i < a + frame; i++) s += x[i] * x[i];
    if (Math.sqrt(s / frame) > gate) {
      sum += s;
      count += frame;
    }
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

export function activeRmsMulti(channels: readonly Float32Array[], start: number, end: number, sampleRate: number): number {
  const values = channels.map((c) => activeRms(c, start, end, sampleRate));
  return Math.sqrt(values.reduce((acc, v) => acc + v * v, 0) / Math.max(1, values.length));
}

export const MATCH_GAIN_MIN = 0.5;
export const MATCH_GAIN_MAX = 2;

/** Gain that brings `processed` to the same speech level as `original` (bounded). */
export function matchGain(originalRms: number, processedRms: number): number {
  if (originalRms <= 0 || processedRms <= 0) return 1;
  return Math.min(MATCH_GAIN_MAX, Math.max(MATCH_GAIN_MIN, originalRms / processedRms));
}

export const LIMITER_CEILING = dbToLinear(-1);
const LIMITER_LOOKAHEAD_SECONDS = 0.005;
const LIMITER_RELEASE_SECONDS = 0.08;

/**
 * Offline look-ahead peak limiter with linked channels. Gain only drops where a
 * peak would exceed the ceiling, so it adds no delay and leaves quiet audio
 * untouched. Returns new arrays.
 */
export function limitPeaks(channels: readonly Float32Array[], sampleRate: number, ceiling = LIMITER_CEILING): Float32Array[] {
  const n = channels[0]?.length ?? 0;
  const target = new Float32Array(n);
  let needsWork = false;
  for (let i = 0; i < n; i++) {
    let peak = 0;
    for (const c of channels) peak = Math.max(peak, Math.abs(c[i]));
    target[i] = peak > ceiling ? ceiling / peak : 1;
    if (target[i] < 1) needsWork = true;
  }
  if (!needsWork) return channels.map((c) => c.slice());
  const half = Math.max(1, Math.round(LIMITER_LOOKAHEAD_SECONDS * sampleRate));
  const minimum = slidingMin(target, half * 2);
  const smooth = boxAverage(minimum, half);
  const releaseStep = 1 - Math.exp(-1 / (LIMITER_RELEASE_SECONDS * sampleRate));
  const gain = new Float32Array(n);
  let g = 1;
  for (let i = 0; i < n; i++) {
    g = Math.min(smooth[i], g + (1 - g) * releaseStep);
    gain[i] = g;
  }
  return channels.map((c) => c.map((v, i) => v * gain[i]));
}

function slidingMin(x: Float32Array, half: number): Float32Array {
  // Monotonic deque: O(n) centred minimum over [i - half, i + half].
  const out = new Float32Array(x.length);
  const deque: number[] = [];
  let head = 0;
  for (let i = 0; i < x.length + half; i++) {
    if (i < x.length) {
      while (deque.length > head && x[deque[deque.length - 1]] >= x[i]) deque.pop();
      deque.push(i);
    }
    const center = i - half;
    if (center < 0) continue;
    while (deque[head] < center - half) head++;
    out[center] = x[deque[head]];
  }
  return out;
}

function boxAverage(x: Float32Array, half: number): Float32Array {
  const out = new Float32Array(x.length);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < x.length + half; i++) {
    if (i < x.length) {
      sum += x[i];
      count++;
    }
    const center = i - half;
    const drop = center - half - 1;
    if (drop >= 0) {
      sum -= x[drop];
      count--;
    }
    if (center >= 0) out[center] = sum / count;
  }
  return out;
}

export interface Contribution {
  /** Processed audio for a padded slice that starts at `sliceStart` (samples). */
  readonly channels: readonly Float32Array[];
  readonly sliceStart: number;
  /** The turn boundaries in samples. */
  readonly start: number;
  readonly end: number;
}

export const CROSSFADE_SECONDS = 0.03;

/**
 * Mixes processed turns into the original. Each turn fades in/out with a
 * linear ramp centred on its boundaries; adjacent turns' ramps sum to 1, and
 * everything outside the turns is the untouched original.
 */
export function blendContributions(
  original: readonly Float32Array[],
  contributions: readonly Contribution[],
  sampleRate: number,
): Float32Array[] {
  const out = original.map((c) => c.slice());
  const fadeFull = Math.round(CROSSFADE_SECONDS * sampleRate);
  for (const contrib of contributions) {
    const fade = Math.max(1, Math.min(fadeFull, contrib.end - contrib.start));
    const half = Math.floor(fade / 2);
    const a = Math.max(0, contrib.start - half);
    const b = Math.min(out[0].length, contrib.end + half);
    for (let i = a; i < b; i++) {
      const w = Math.min(1, (i - (contrib.start - half)) / fade, (contrib.end + half - i) / fade);
      if (w <= 0) continue;
      const j = i - contrib.sliceStart;
      for (let c = 0; c < out.length; c++) {
        const processed = contrib.channels[c]?.[j] ?? original[c][i];
        out[c][i] += w * (processed - original[c][i]);
      }
    }
  }
  return out;
}

/** Pads with zeros or trims so the processed slice matches the input length exactly. */
export function fitLength(channels: readonly Float32Array[], length: number): Float32Array[] {
  return channels.map((c) => {
    if (c.length === length) return c;
    const out = new Float32Array(length);
    out.set(c.subarray(0, Math.min(length, c.length)));
    return out;
  });
}

export function scale(channels: readonly Float32Array[], gain: number): Float32Array[] {
  return channels.map((c) => c.map((v) => v * gain));
}
