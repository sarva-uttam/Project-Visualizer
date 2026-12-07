// What the radio waves react to: a compact description of the audio that is
// actually heard, 100 values per second. Built once for each version of the
// track (after an edit, or when the radio effect changes) by the same code in
// the browser preview and in both exporters.
//
// Everything that needs memory (smoothing, holding a pitch, the travel of the
// waves) is worked out here in advance, so the picture at time t is a pure
// lookup: seeking or replaying always shows the same shape, and nothing moves
// on its own during silence.
import { biquad, runner } from './dsp/biquad.ts';
import { createFft } from './dsp/fft.ts';
import { PITCH_RATE, pitchAt } from './dsp/pitch.ts';
import { clamp, percentile, powerToDb } from './math.ts';

export const FRAME_RATE = 100;
const SAMPLE_RATE = 48000;
const ANALYSIS_RATE = 24000; // keeps everything up to 11 kHz, so S and T are seen
const FFT_SIZE = 512; // 21 ms
const PITCH_STEP = 2; // pitch is measured on every second frame

/** Upper edges (Hz) of the three bands: voice body, mouth resonances, S/T/F sounds. */
const BAND_EDGES = [90, 900, 3500, 11000] as const;
/** A band this far below the overall level is noise, not something to magnify (dB). */
const BAND_FLOOR_DB = [-12, -22, -26] as const;

/** Loudness range shown, below the recording's loud passages (dB). */
const RANGE_DB = 34;
const MIN_RANGE_DB = 22;
const ABSOLUTE_GATE_DB = -58;
const NOISE_MARGIN_DB = 8;
const FLAT = 0.01;

/** Pitch that gives the middle wave spacing. */
const NEUTRAL_PITCH = 150;
const MAX_OCTAVES = 1.2;
/** Wave travel per second at full loudness, in radians. */
const TRAVEL = 7;

export interface VisualData {
  readonly duration: number;
  /** Loudness 0..1; exactly 0 in silence. */
  readonly level: Float32Array;
  /** Share 0..1 of voice body, mouth resonances and S/T sounds. */
  readonly bands: readonly Float32Array[];
  /** Sudden changes (consonants, word starts) 0..1. */
  readonly onset: Float32Array;
  /** Voice pitch in octaves around NEUTRAL_PITCH; holds its last value, then relaxes to 0, when there is no clear pitch. */
  readonly pitch: Float32Array;
  /** Measured pitch in Hz, 0 = none. */
  readonly pitchHz: Float32Array;
  /** How far the waves have travelled; stands still in silence. */
  readonly phase: Float32Array;
}

/** `sample(i)` returns the heard audio as mono, -1..1. */
export function buildVisualData(sample: (i: number) => number, length: number): VisualData {
  const audio = decimate(sample, length, SAMPLE_RATE / ANALYSIS_RATE, SAMPLE_RATE);
  const frames = Math.floor((length / SAMPLE_RATE) * FRAME_RATE) + 1;
  const { total, bandPower, flux } = measureSpectrum(audio, frames);
  const db = total.map(powerToDb);
  const loud = Math.max(percentile(db, 0.95), ABSOLUTE_GATE_DB + MIN_RANGE_DB);
  const noise = percentile(db, 0.1) + NOISE_MARGIN_DB;
  const gate = Math.max(ABSOLUTE_GATE_DB, loud - RANGE_DB, Math.min(noise, loud - MIN_RANGE_DB));
  const open = db.map((v) => clamp((v - gate) / (loud - gate), 0, 1));
  const level = smooth(open, 0.015, 0.16).map((v) => (v < FLAT ? 0 : v));
  const bands = bandPower.map((power, b) => {
    const reference = Math.max(Math.sqrt(percentile(power, 0.95)), 10 ** ((loud + BAND_FLOOR_DB[b]) / 20));
    return smooth(power.map((p) => Math.min(1, Math.sqrt(p) / reference)), 0.01, 0.09);
  });
  const onset = smooth(flux.map((f, k) => clamp((f - 3) / 12, 0, 1) * Math.min(1, open[k] * 2)), 0.005, 0.12);
  const pitchHz = measurePitch(audio, frames, open);
  return { duration: length / SAMPLE_RATE, level, bands, onset, pitch: pitchContour(pitchHz), pitchHz, phase: travel(level) };
}

/** Low-passed copy at a lower sample rate. */
function decimate(sample: (i: number) => number, length: number, ratio: number, sampleRate: number): Float32Array {
  const cutoff = (sampleRate / ratio) * 0.45;
  const a = runner(biquad('lowpass', cutoff, sampleRate, 0.54));
  const b = runner(biquad('lowpass', cutoff, sampleRate, 1.31));
  const out = new Float32Array(Math.floor(length / ratio));
  for (let k = 0, i = 0; k < out.length; k++) {
    out[k] = b(a(sample(i++)));
    for (let j = 1; j < ratio; j++) b(a(sample(i++)));
  }
  return out;
}

function measureSpectrum(x: Float32Array, frames: number): { total: Float32Array; bandPower: Float32Array[]; flux: Float32Array } {
  const fft = createFft(FFT_SIZE);
  const window = Float64Array.from({ length: FFT_SIZE }, (_v, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / FFT_SIZE));
  const norm = 2 / (FFT_SIZE * window.reduce((sum, w) => sum + w * w, 0)); // bins → signal power
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const edges = BAND_EDGES.map((hz) => Math.round((hz * FFT_SIZE) / ANALYSIS_RATE));
  const bandPower = edges.slice(1).map(() => new Float32Array(frames));
  const total = new Float32Array(frames);
  const load = (target: Float64Array, frame: number): void => {
    const start = Math.round((frame / FRAME_RATE) * ANALYSIS_RATE) - FFT_SIZE / 2;
    for (let i = 0; i < FFT_SIZE; i++) {
      const j = start + i;
      target[i] = j >= 0 && j < x.length ? x[j] * window[i] : 0;
    }
  };
  // Two real frames share one complex transform; their spectra separate by symmetry.
  for (let k = 0; k < frames; k += 2) {
    load(re, k);
    load(im, k + 1);
    fft(re, im);
    for (let b = 0; b < bandPower.length; b++) {
      let even = 0;
      let odd = 0;
      for (let bin = edges[b]; bin < edges[b + 1]; bin++) {
        const m = FFT_SIZE - bin;
        even += (re[bin] + re[m]) ** 2 + (im[bin] - im[m]) ** 2;
        odd += (im[bin] + im[m]) ** 2 + (re[m] - re[bin]) ** 2;
      }
      [even, odd].forEach((sum, i) => {
        if (k + i >= frames) return;
        bandPower[b][k + i] = (sum / 4) * norm;
        total[k + i] += (sum / 4) * norm;
      });
    }
  }
  // Average rise of the bands (dB) against 20 ms earlier, ignoring changes far below speech.
  const flux = total.map((_v, k) => bandPower.reduce((sum, p) => sum + Math.max(0, powerToDb(p[k] + 1e-6) - powerToDb((p[k - 2] ?? 0) + 1e-6)), 0) / bandPower.length);
  return { total, bandPower, flux };
}

function smooth(raw: Float32Array, riseSeconds: number, fallSeconds: number): Float32Array {
  const rise = 1 - Math.exp(-1 / (riseSeconds * FRAME_RATE));
  const fall = 1 - Math.exp(-1 / (fallSeconds * FRAME_RATE));
  let value = 0;
  return raw.map((v) => (value += (v - value) * (v > value ? rise : fall)));
}

function measurePitch(audio: Float32Array, frames: number, open: Float32Array): Float32Array {
  const low = decimate((i) => audio[i], audio.length, ANALYSIS_RATE / PITCH_RATE, ANALYSIS_RATE);
  const raw = new Float32Array(Math.ceil(frames / PITCH_STEP));
  for (let k = 0; k < raw.length; k++) {
    const frame = k * PITCH_STEP;
    if (open[frame] > 0.15) raw[k] = pitchAt(low, Math.round((frame / FRAME_RATE) * PITCH_RATE));
  }
  // Median of five removes single wrong readings.
  const median = raw.map((_v, k) => [-2, -1, 0, 1, 2].map((d) => raw[k + d] ?? 0).sort((a, b) => a - b)[2]);
  return new Float32Array(frames).map((_v, k) => median[Math.floor(k / PITCH_STEP)]);
}

function pitchContour(hz: Float32Array): Float32Array {
  const follow = 1 - Math.exp(-1 / (0.07 * FRAME_RATE));
  const relax = Math.exp(-1 / (0.8 * FRAME_RATE));
  let target = 0;
  let value = 0;
  return hz.map((f) => {
    target = f > 0 ? clamp(Math.log2(f / NEUTRAL_PITCH), -MAX_OCTAVES, MAX_OCTAVES) : target * relax;
    return (value += (target - value) * follow);
  });
}

function travel(level: Float32Array): Float32Array {
  let phase = 0;
  return level.map((v) => (phase += (TRAVEL * v) / FRAME_RATE));
}

/** Value of a track at time t (seconds), between its two nearest frames. */
export function valueAt(track: Float32Array, t: number): number {
  const p = clamp(t * FRAME_RATE, 0, track.length - 1);
  const i = Math.floor(p);
  const next = track[Math.min(track.length - 1, i + 1)];
  return track[i] + (next - track[i]) * (p - i);
}
