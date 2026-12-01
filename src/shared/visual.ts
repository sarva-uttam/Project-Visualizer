// Compact, deterministic analysis of the processed audio that drives the
// waveform. The server computes it once per processed render and stores it as
// visual.bin; the browser preview and the MP4 export read the same bytes, so
// the animation at time t is identical in both.
//
// The line is a smooth sum of a few sine components. Overall height follows
// the gated speech loudness; the mix of components follows the energy in six
// frequency bands, so different voices and sounds give different shapes.
// Phases advance with time, so motion is continuous from frame to frame.

export const ENV_RATE = 200; // analysis frames per second
export const BAND_CENTERS_HZ = [150, 300, 600, 1200, 2400, 4800] as const;
const BAND_Q = 1.2;
const ENV_WINDOW_SECONDS = 0.02;
const GATE_DB = -50; // below this the line is perfectly flat
const FULL_SCALE_DB = -14; // speech at this level gives full swing
const ATTACK_SECONDS = 0.012;
const RELEASE_SECONDS = 0.14;
const BAND_SMOOTH_SECONDS = 0.06;
const FLAT_THRESHOLD = 0.01;
/** Cycles of each component across the line, and its drift speed (rad/s). */
const COMPONENT_CYCLES = [1.5, 2.5, 3.5, 5, 6.5, 8] as const;
const COMPONENT_SPEED = [2.1, -3.3, 4.7, -6.1, 7.9, -9.7] as const;
const MAGIC = 0x32565643; // "CVV2"

export interface VisualData {
  readonly duration: number;
  /** 0..1, gated and smoothed loudness at ENV_RATE. */
  readonly env: Float32Array;
  /** Relative band weights (sum 1) at ENV_RATE, BAND_CENTERS_HZ.length per frame. */
  readonly bands: Float32Array;
}

const BAND_COUNT = BAND_CENTERS_HZ.length;

export function buildVisualData(mono: Float32Array, sampleRate: number): VisualData {
  const frames = Math.ceil((mono.length / sampleRate) * ENV_RATE);
  return {
    duration: mono.length / sampleRate,
    env: buildEnvelope(mono, sampleRate, frames),
    bands: buildBands(mono, sampleRate, frames),
  };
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

/** RBJ band-pass biquad (constant 0 dB peak gain). */
function bandPass(x: Float32Array, sampleRate: number, freq: number): Float32Array {
  const w0 = (2 * Math.PI * Math.min(freq, sampleRate * 0.45)) / sampleRate;
  const alpha = Math.sin(w0) / (2 * BAND_Q);
  const a0 = 1 + alpha;
  const b0 = alpha / a0;
  const b2 = -alpha / a0;
  const a1 = (-2 * Math.cos(w0)) / a0;
  const a2 = (1 - alpha) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

function buildBands(x: Float32Array, sampleRate: number, frames: number): Float32Array {
  const perBand = BAND_CENTERS_HZ.map((f) => {
    const filtered = bandPass(x, sampleRate, f);
    const raw = new Float32Array(frames);
    for (let k = 0; k < frames; k++) raw[k] = frameRms(filtered, sampleRate, k);
    return smoothAsymmetric(raw, BAND_SMOOTH_SECONDS, BAND_SMOOTH_SECONDS);
  });
  const out = new Float32Array(frames * BAND_COUNT);
  for (let k = 0; k < frames; k++) {
    let total = 0;
    for (let b = 0; b < BAND_COUNT; b++) total += perBand[b][k];
    for (let b = 0; b < BAND_COUNT; b++) out[k * BAND_COUNT + b] = total > 1e-9 ? perBand[b][k] / total : 1 / BAND_COUNT;
  }
  return out;
}

function interpolate(data: Float32Array, position: number, stride = 1, offset = 0): number {
  const frames = data.length / stride;
  if (frames === 0) return 0;
  const p = Math.max(0, Math.min(frames - 1, position));
  const i = Math.floor(p);
  const j = Math.min(frames - 1, i + 1);
  const frac = p - i;
  return data[i * stride + offset] * (1 - frac) + data[j * stride + offset] * frac;
}

export function envelopeAt(visual: VisualData, t: number): number {
  if (t < 0 || t > visual.duration) return 0;
  return interpolate(visual.env, t * ENV_RATE);
}

/**
 * Waveform shape at time t as `points` values in [-1, 1]. Its peak equals the
 * loudness level and both ends taper to the centre line. During pauses every
 * value is exactly 0, so the line is flat.
 */
export function sampleWaveform(visual: VisualData, t: number, points: number): Float32Array {
  const out = new Float32Array(points);
  const level = envelopeAt(visual, t);
  if (level <= 0 || points < 2) return out;
  const weights = BAND_CENTERS_HZ.map((_f, b) => interpolate(visual.bands, t * ENV_RATE, BAND_COUNT, b));
  let peak = 1e-9;
  for (let i = 0; i < points; i++) {
    const x = i / (points - 1);
    let y = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      y += weights[b] * Math.sin(2 * Math.PI * COMPONENT_CYCLES[b] * x + COMPONENT_SPEED[b] * t + b * 1.7);
    }
    out[i] = y * (0.5 - 0.5 * Math.cos(2 * Math.PI * x));
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < points; i++) out[i] = (out[i] / peak) * level;
  return out;
}

const HEADER_BYTES = 24;

export function serializeVisual(v: VisualData): Uint8Array {
  const bytes = new Uint8Array(HEADER_BYTES + (v.env.length + v.bands.length) * 4);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true);
  view.setFloat64(4, v.duration, true);
  view.setUint32(12, v.env.length, true);
  view.setUint32(16, v.bands.length, true);
  view.setUint32(20, BAND_COUNT, true);
  new Float32Array(bytes.buffer, HEADER_BYTES, v.env.length).set(v.env);
  new Float32Array(bytes.buffer, HEADER_BYTES + v.env.length * 4, v.bands.length).set(v.bands);
  return bytes;
}

export function deserializeVisual(input: ArrayBuffer | Uint8Array): VisualData {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const copy = bytes.slice(); // aligned private copy
  const view = new DataView(copy.buffer);
  if (copy.byteLength < HEADER_BYTES || view.getUint32(0, true) !== MAGIC) throw new Error('Invalid visual data');
  const envLength = view.getUint32(12, true);
  const bandsLength = view.getUint32(16, true);
  if (view.getUint32(20, true) !== BAND_COUNT || bandsLength !== envLength * BAND_COUNT) throw new Error('Incompatible visual data');
  if (copy.byteLength !== HEADER_BYTES + (envLength + bandsLength) * 4) throw new Error('Truncated visual data');
  return {
    duration: view.getFloat64(4, true),
    env: new Float32Array(copy.buffer, HEADER_BYTES, envLength),
    bands: new Float32Array(copy.buffer, HEADER_BYTES + envLength * 4, bandsLength),
  };
}
