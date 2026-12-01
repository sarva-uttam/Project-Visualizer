// Compact, deterministic waveform data for one audio track. It is built once
// per track (the original at import, the processed audio at every render):
//
//   - pcm: the audio itself, mixed to mono and decimated to SCOPE_RATE Int16,
//   - env: a gated loudness envelope at ENV_RATE that is exactly 0 in silence,
//   - reference: a robust peak level used to scale the PCM to [-1, 1].
//
// The browser preview and the MP4 export call the same timelineBars() with
// the same bytes, so the line at time t is identical in both. The picture is
// a scrolling timeline of real peak levels ending at t (like a recording
// app); nothing is driven by a clock, a random source or a loop.

export const ENV_RATE = 200; // envelope frames per second
export const SCOPE_RATE = 8000; // stored PCM sample rate
const ENV_WINDOW_SECONDS = 0.02;
const GATE_DB = -50; // below this the line is perfectly flat
const FULL_SCALE_DB = -14; // speech at this level reads as fully "on"
const ATTACK_SECONDS = 0.012;
const RELEASE_SECONDS = 0.14;
const FLAT_THRESHOLD = 0.01;
/** Envelope level at which the gate is fully open; below it the line fades toward flat. */
const GATE_OPEN_LEVEL = 0.12;
const REFERENCE_PERCENTILE = 0.995;
const MIN_REFERENCE = 0.003;
/** Values above this are softly compressed so peaks never exceed the swing height. */
const SOFT_KNEE = 0.75;
const MAGIC = 0x33565643; // "CVV3"

export interface VisualData {
  readonly duration: number;
  /** 0..1, gated and smoothed loudness at ENV_RATE. */
  readonly env: Float32Array;
  /** Mono PCM at SCOPE_RATE. */
  readonly pcm: Int16Array;
  /** Robust peak of the speech samples (linear, 0..1). */
  readonly reference: number;
}

export function buildVisualData(mono: Float32Array, sampleRate: number): VisualData {
  const frames = Math.ceil((mono.length / sampleRate) * ENV_RATE);
  const env = buildEnvelope(mono, sampleRate, frames);
  const pcm = decimate(mono, sampleRate);
  return { duration: mono.length / sampleRate, env, pcm, reference: robustPeak(pcm, env) };
}

function frameRms(x: Float32Array, sampleRate: number, k: number): number {
  const half = Math.round((ENV_WINDOW_SECONDS * sampleRate) / 2);
  const center = Math.round((k / ENV_RATE) * sampleRate);
  const a = Math.max(0, center - half);
  const b = Math.min(x.length, center + half);
  let sum = 0;
  for (let i = a; i < b; i++) sum += x[i] * x[i];
  return Math.sqrt(sum / Math.max(1, b - a));
}

function smoothAsymmetric(raw: Float32Array, attackSeconds: number, releaseSeconds: number): Float32Array {
  const attack = 1 - Math.exp(-1 / (attackSeconds * ENV_RATE));
  const release = 1 - Math.exp(-1 / (releaseSeconds * ENV_RATE));
  const out = new Float32Array(raw.length);
  let level = 0;
  for (let k = 0; k < raw.length; k++) {
    level += (raw[k] - level) * (raw[k] > level ? attack : release);
    out[k] = level;
  }
  return out;
}

function buildEnvelope(x: Float32Array, sampleRate: number, frames: number): Float32Array {
  const raw = new Float32Array(frames);
  for (let k = 0; k < frames; k++) {
    const db = 20 * Math.log10(frameRms(x, sampleRate, k) + 1e-12);
    raw[k] = db <= GATE_DB ? 0 : Math.min(1, (db - GATE_DB) / (FULL_SCALE_DB - GATE_DB));
  }
  return smoothAsymmetric(raw, ATTACK_SECONDS, RELEASE_SECONDS).map((v) => (v < FLAT_THRESHOLD ? 0 : v));
}

/** Box-filter decimation to SCOPE_RATE (the average of each output period acts as the low-pass). */
function decimate(x: Float32Array, sampleRate: number): Int16Array {
  const ratio = sampleRate / SCOPE_RATE;
  const out = new Int16Array(Math.floor(x.length / ratio));
  for (let k = 0; k < out.length; k++) {
    const a = Math.floor(k * ratio);
    const b = Math.min(x.length, Math.max(a + 1, Math.floor((k + 1) * ratio)));
    let sum = 0;
    for (let i = a; i < b; i++) sum += x[i];
    out[k] = Math.max(-32767, Math.min(32767, Math.round((sum / (b - a)) * 32767)));
  }
  return out;
}

/** 99.5th percentile of |sample| where the envelope is open; falls back to MIN_REFERENCE. */
function robustPeak(pcm: Int16Array, env: Float32Array): number {
  const histogram = new Uint32Array(32768);
  let count = 0;
  for (let k = 0; k < pcm.length; k++) {
    const e = env[Math.min(env.length - 1, Math.floor((k / SCOPE_RATE) * ENV_RATE))] ?? 0;
    if (e <= 0) continue;
    histogram[Math.abs(pcm[k])]++;
    count++;
  }
  if (count === 0) return MIN_REFERENCE;
  const target = count * REFERENCE_PERCENTILE;
  let seen = 0;
  for (let v = 0; v < histogram.length; v++) {
    seen += histogram[v];
    if (seen >= target) return Math.max(MIN_REFERENCE, v / 32767);
  }
  return 1;
}

function interpolate(data: Float32Array, position: number): number {
  const frames = data.length;
  if (frames === 0) return 0;
  const p = Math.max(0, Math.min(frames - 1, position));
  const i = Math.floor(p);
  const j = Math.min(frames - 1, i + 1);
  const frac = p - i;
  return data[i] * (1 - frac) + data[j] * frac;
}

export function envelopeAt(visual: VisualData, t: number): number {
  if (t < 0 || t > visual.duration) return 0;
  return interpolate(visual.env, t * ENV_RATE);
}

function softClip(x: number): number {
  if (x <= SOFT_KNEE) return x;
  const room = 1 - SOFT_KNEE;
  return SOFT_KNEE + room * Math.tanh((x - SOFT_KNEE) / room);
}

/** The track's reference peak is drawn at this share of the full swing, leaving headroom for louder peaks. */
const REFERENCE_HEIGHT = 0.8;
/** Bars per second of audio on the scrolling timeline (one bar = one fixed time slice). */
export const PEAK_RATE = 40;
const peakCache = new WeakMap<VisualData, Float32Array>();

/**
 * One value per 1/PEAK_RATE s slice of the track, in [0, 1]: the loudest
 * sample in the slice relative to the track's reference level, softly
 * limited, and gated by the loudness envelope so silence is exactly 0.
 * Computed once per track and cached; the same bytes always give the same
 * values in the preview and the export.
 */
export function peakEnvelope(visual: VisualData): Float32Array {
  const cached = peakCache.get(visual);
  if (cached) return cached;
  const { pcm } = visual;
  const perBin = SCOPE_RATE / PEAK_RATE;
  const bins = Math.ceil(pcm.length / perBin);
  const out = new Float32Array(bins);
  const scale = REFERENCE_HEIGHT / (visual.reference * 32767);
  for (let k = 0; k < bins; k++) {
    const gate = Math.min(1, envelopeAt(visual, (k + 0.5) / PEAK_RATE) / GATE_OPEN_LEVEL);
    if (gate <= 0) continue;
    let peak = 0;
    const end = Math.min(pcm.length, (k + 1) * perBin);
    for (let i = k * perBin; i < end; i++) peak = Math.max(peak, Math.abs(pcm[i]));
    out[k] = softClip(peak * scale) * gate;
  }
  peakCache.set(visual, out);
  return out;
}

export interface TimelineLayout {
  /** Left and right end of the moving section; outside it the line is a straight baseline. */
  readonly x0: number;
  readonly x1: number;
  readonly pxPerSecond: number;
  /** Fraction of the moving section over which bars fade into the baseline at each end. */
  readonly fadeLeft: number;
  readonly fadeRight: number;
}

export interface TimelineBar {
  /** Centre of the bar in output pixels. */
  readonly x: number;
  /** Half-height of the mirrored bar in [0, 1]. */
  readonly value: number;
}

function smoothstep(u: number): number {
  const v = Math.max(0, Math.min(1, u));
  return v * v * (3 - 2 * v);
}

function fadeWeight(x: number, layout: TimelineLayout): number {
  const width = layout.x1 - layout.x0;
  const u = (x - layout.x0) / width;
  const left = layout.fadeLeft > 0 ? smoothstep(u / layout.fadeLeft) : 1;
  const right = layout.fadeRight > 0 ? smoothstep((1 - u) / layout.fadeRight) : 1;
  return Math.min(left, right);
}

/**
 * The recording-app timeline at playback time t: the newest audio is at the
 * right end (x1), older audio further left, moving right to left as t grows.
 * Each bar is one fixed time slice, so bars slide smoothly instead of
 * changing shape. Nothing is shown for times before 0 or after the end, and
 * t is clamped to the track, so the picture stops when playback ends.
 */
export function timelineBars(visual: VisualData | null, t: number, layout: TimelineLayout): TimelineBar[] {
  if (!visual) return [];
  const peaks = peakEnvelope(visual);
  const now = Math.max(0, Math.min(visual.duration, Number.isFinite(t) ? t : 0));
  const span = (layout.x1 - layout.x0) / layout.pxPerSecond;
  const newest = Math.min(peaks.length - 1, Math.floor(now * PEAK_RATE - 0.5));
  const oldest = Math.max(0, Math.ceil((now - span) * PEAK_RATE - 0.5));
  const bars: TimelineBar[] = [];
  for (let k = oldest; k <= newest; k++) {
    const x = layout.x1 - (now - (k + 0.5) / PEAK_RATE) * layout.pxPerSecond;
    if (x < layout.x0 || x > layout.x1) continue;
    const weight = fadeWeight(x, layout);
    bars.push({ x, value: weight > 0 ? peaks[k] * weight : 0 });
  }
  return bars;
}

const HEADER_BYTES = 28;

export function serializeVisual(v: VisualData): Uint8Array {
  const bytes = new Uint8Array(HEADER_BYTES + v.env.length * 4 + v.pcm.length * 2);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true);
  view.setFloat64(4, v.duration, true);
  view.setUint32(12, v.env.length, true);
  view.setUint32(16, v.pcm.length, true);
  view.setUint32(20, SCOPE_RATE, true);
  view.setFloat32(24, v.reference, true);
  new Float32Array(bytes.buffer, HEADER_BYTES, v.env.length).set(v.env);
  new Int16Array(bytes.buffer, HEADER_BYTES + v.env.length * 4, v.pcm.length).set(v.pcm);
  return bytes;
}

export function deserializeVisual(input: ArrayBuffer | Uint8Array): VisualData {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const copy = bytes.slice(); // aligned private copy
  const view = new DataView(copy.buffer);
  if (copy.byteLength < HEADER_BYTES || view.getUint32(0, true) !== MAGIC) throw new Error('Invalid visual data');
  const envLength = view.getUint32(12, true);
  const pcmLength = view.getUint32(16, true);
  if (view.getUint32(20, true) !== SCOPE_RATE) throw new Error('Incompatible visual data');
  if (copy.byteLength !== HEADER_BYTES + envLength * 4 + pcmLength * 2) throw new Error('Truncated visual data');
  const reference = view.getFloat32(24, true);
  if (!(reference > 0)) throw new Error('Invalid visual data');
  return {
    duration: view.getFloat64(4, true),
    env: new Float32Array(copy.buffer, HEADER_BYTES, envLength),
    pcm: new Int16Array(copy.buffer, HEADER_BYTES + envLength * 4, pcmLength),
    reference,
  };
}
