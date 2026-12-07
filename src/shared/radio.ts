// FM Radio effect for spoken recordings: focused, even and present, like a
// presenter on a clear FM station. Pitch, timing and words are untouched; the
// chain only changes tone and level:
//
//   1. input levelled to a fixed loudness, so quiet and loud files react alike
//   2. speech EQ, limited to FM's 15 kHz (zero phase)
//   3. the balance of four bands is moved toward a broadcast voice, within
//      limits, so a dull and a bright microphone both end up clear
//   4. slow leveller, then compression per band (the top band also tames S)
//   5. gentle expander, so pauses do not fill up with room noise
//   6. loudness matched to the original, then a look-ahead peak limiter
//
// The strength slider blends this full-strength result with the original.
// Both are sample-aligned, so the blend is a clean, click-free change of tone.
import { biquad, filterZeroPhase, type Biquad } from './dsp/biquad.ts';
import { integratedLoudness } from './dsp/loudness.ts';
import { clamp, dbToGain, powerToDb } from './math.ts';
import { INT16_SCALE, toInt16, type Pcm16 } from './wav.ts';

export interface RadioSettings {
  readonly enabled: boolean;
  /** 1 (subtle) to 100 (full broadcast sound). */
  readonly strength: number;
}

export const DEFAULT_RADIO: RadioSettings = { enabled: false, strength: 50 };
const MIN_STRENGTH = 1;
const MAX_STRENGTH = 100;
/** Share of the processed sound at strength 1. */
const SUBTLE_MIX = 0.08;

/** Share of the processed track in what is heard: 0 = original, 1 = full effect. */
export function radioMix(radio: RadioSettings): number {
  if (!radio.enabled) return 0;
  return 1 - ((1 - SUBTLE_MIX) * (MAX_STRENGTH - radio.strength)) / (MAX_STRENGTH - MIN_STRENGTH);
}

export function parseRadio(input: unknown): RadioSettings {
  const r = (input ?? {}) as Record<string, unknown>;
  const strength = typeof r.strength === 'number' && Number.isFinite(r.strength) ? Math.round(clamp(r.strength, MIN_STRENGTH, MAX_STRENGTH)) : DEFAULT_RADIO.strength;
  return { enabled: r.enabled === true, strength };
}

const SAMPLE_RATE = 48000;
const WORK_LOUDNESS = -20;
const MAX_INPUT_GAIN_DB = 40;
/** Gains are computed once per millisecond and interpolated in between. */
const HOP = 48;
const BLOCK = HOP * 10_000; // 10 s
const PAD = HOP * 250; // filter settling room on both sides of a block

// Gains here are half of the intended boost, because filters run twice.
const TONE: readonly Biquad[] = [
  biquad('highpass', 70, SAMPLE_RATE),
  biquad('peak', 420, SAMPLE_RATE, 0.9, -1.5), // less boxiness, -3 dB
  biquad('peak', 3000, SAMPLE_RATE, 0.8, 1), // presence, +2 dB on top of the band balance
  biquad('lowpass', 15000, SAMPLE_RATE),
];
/** Band edges in Hz. */
const SPLITS: ReadonlyArray<readonly Biquad[]> = [200, 1800, 5500].map((f) => [biquad('lowpass', f, SAMPLE_RATE)]);

interface BandSpec {
  /** Average level of this band in a broadcast voice, relative to the whole (dB). */
  readonly share: number;
  /** How far the automatic balance may turn the band down or up (dB). */
  readonly balance: readonly [number, number];
  readonly ratio: number;
  readonly attackMs: number;
  readonly releaseMs: number;
}

/** Lows, body, presence, sibilance. */
const BANDS: readonly BandSpec[] = [
  { share: -7, balance: [-6, 4], ratio: 3, attackMs: 8, releaseMs: 160 },
  { share: -2, balance: [-4, 8], ratio: 3, attackMs: 4, releaseMs: 120 },
  { share: -10, balance: [-4, 13], ratio: 3, attackMs: 2, releaseMs: 80 },
  { share: -15, balance: [-6, 11], ratio: 4, attackMs: 1, releaseMs: 50 },
];
/** Compression starts this far below a band's average speech level (dB). */
const KNEE_BELOW_AVERAGE = 8;
const LEVELLER = { target: -20, gateDb: -38, fallMs: 600, riseMs: 1500, rangeDb: 6, windowMs: 300 } as const;
const EXPANDER = { threshold: -41, slope: 1.2, maxCutDb: 24, openMs: 3, closeMs: 120 } as const;
const CEILING_DB = -1.5;
/** Peaks are also held this far above the average loudness; natural speech peaks reach about 20 dB. */
const PEAK_ABOVE_LOUDNESS_DB = 13;
const LIMITER_HOPS = 3; // look-ahead and smoothing, in ms
const LOOKAHEAD = 2 * HOP;
/** The tone balance is measured on short passages spread evenly over the recording. */
const BALANCE_PASSAGES = 12;
const BALANCE_PASSAGE = HOP * 3000; // 3 s

const coefficient = (ms: number): number => 1 - Math.exp(-1 / ms);

/** Follows `target` with separate speeds for rising and falling values (per millisecond step). */
function follower(start: number, riseMs: number, fallMs: number): (target: number) => number {
  const rise = coefficient(riseMs);
  const fall = coefficient(fallMs);
  let value = start;
  return (target) => (value += (target - value) * (target > value ? rise : fall));
}

/** Returns a function that gives each band's linear gain for the next millisecond. */
function gainComputer(balanceDb: readonly number[]): (bandPowers: readonly number[]) => number[] {
  const bands = BANDS.map((b, i) => ({ ...b, boost: balanceDb[i], knee: WORK_LOUDNESS + b.share - KNEE_BELOW_AVERAGE, reduce: follower(0, b.attackMs, b.releaseMs) }));
  const slowPower = follower(0, LEVELLER.windowMs, LEVELLER.windowMs);
  const level = follower(0, LEVELLER.riseMs, LEVELLER.fallMs);
  const speech = follower(1e-9, 2, 60);
  const cut = follower(EXPANDER.maxCutDb, EXPANDER.closeMs, EXPANDER.openMs);
  let levelDb = 0;
  return (powers) => {
    const total = powers.reduce((a, b) => a + b, 0);
    const loud = powerToDb(speech(total));
    const average = powerToDb(slowPower(total));
    // Only adjust while someone speaks; in pauses the gain is held.
    if (loud > LEVELLER.gateDb) levelDb = level(clamp(LEVELLER.target - average, -LEVELLER.rangeDb, LEVELLER.rangeDb));
    const cutDb = cut(clamp((EXPANDER.threshold - loud) * EXPANDER.slope, 0, EXPANDER.maxCutDb));
    return bands.map((b, i) => {
      const gainDb = levelDb + b.boost;
      const reduction = b.reduce(Math.max(0, powerToDb(powers[i]) + gainDb - b.knee) * (1 - 1 / b.ratio));
      return dbToGain(gainDb - reduction - cutDb);
    });
  };
}

/** The edited recording at full radio strength, same length and same loudness as the input. */
export function renderRadio(input: Pcm16): Pcm16 {
  return finish(radioSteps(input));
}

/** Runs stepwise work to its end in one go. */
export function finish<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** renderRadio in short steps, so a worker can drop it halfway when a newer edit arrives. */
export function* radioSteps(input: Pcm16): Generator<void, Pcm16> {
  if (input.sampleRate !== SAMPLE_RATE) throw new Error('The radio effect needs 48 kHz audio.');
  const loudness = integratedLoudness(input.channels, 1 / INT16_SCALE);
  if (!Number.isFinite(loudness)) return input; // silence: nothing to process
  yield;
  const processed = yield* compress(input, dbToGain(Math.min(MAX_INPUT_GAIN_DB, WORK_LOUDNESS - loudness)) / INT16_SCALE);
  const match = dbToGain(loudness - integratedLoudness(processed));
  const ceiling = dbToGain(Math.min(CEILING_DB, loudness + PEAK_ABOVE_LOUDNESS_DB));
  return { sampleRate: SAMPLE_RATE, channels: limit(processed, match, ceiling) };
}

type BandBuffers = ReadonlyArray<readonly Float32Array[]>; // [channel][band]

/** EQ and dynamics, ten seconds at a time so long recordings do not need several extra copies in memory. */
function* compress(input: Pcm16, scale: number): Generator<void, Float32Array[]> {
  const length = input.channels[0].length;
  const out = input.channels.map(() => new Float32Array(length));
  const work: BandBuffers = input.channels.map(() => BANDS.map(() => new Float32Array(BLOCK + 2 * PAD)));
  const gains = gainComputer(measureBalance(input, scale, work));
  let previous = BANDS.map(() => 0);
  for (let start = 0; start < length; start += BLOCK) {
    const from = Math.max(0, start - PAD);
    const end = Math.min(length, start + BLOCK);
    const loaded = Math.min(length, end + PAD);
    input.channels.forEach((ch, c) => splitBands(ch, from, loaded, scale, work[c]));
    for (let hop = start; hop < end; hop += HOP) {
      const hopEnd = Math.min(end, hop + HOP);
      const a = Math.min(hop + LOOKAHEAD, loaded - 1);
      const next = gains(bandPowers(work, a - from, Math.min(a + HOP, loaded) - from));
      applyGains(work, out, hop, hopEnd, from, previous, next);
      previous = next;
    }
    yield;
  }
  return out;
}

/** Gain (dB) that moves each band's average speech level toward a broadcast voice. */
function measureBalance(input: Pcm16, scale: number, work: BandBuffers): number[] {
  const length = input.channels[0].length;
  const passages = Math.min(BALANCE_PASSAGES, Math.ceil(length / BALANCE_PASSAGE));
  const sums = BANDS.map(() => 0);
  for (let n = 0; n < passages; n++) {
    const from = Math.floor((n * length) / passages);
    const to = Math.min(length, from + BALANCE_PASSAGE);
    input.channels.forEach((ch, c) => splitBands(ch, from, to, scale, work[c]));
    for (let hop = from; hop + HOP <= to; hop += HOP) {
      const powers = bandPowers(work, hop - from, hop + HOP - from);
      if (powerToDb(powers.reduce((a, b) => a + b, 0)) < LEVELLER.gateDb) continue;
      powers.forEach((p, k) => (sums[k] += p));
    }
  }
  const total = sums.reduce((a, b) => a + b, 0);
  return BANDS.map((b, k) => (total > 0 ? clamp(b.share - powerToDb(sums[k] / total), ...b.balance) : 0));
}

/** Fills the band buffers with the toned signal; the bands always add up to the whole. */
function splitBands(source: Int16Array, from: number, to: number, scale: number, bands: readonly Float32Array[]): void {
  const n = to - from;
  const top = bands[bands.length - 1];
  for (let i = 0; i < n; i++) top[i] = source[from + i] * scale;
  filterZeroPhase(top, n, TONE);
  SPLITS.forEach((split, k) => {
    bands[k].set(top.subarray(0, n));
    filterZeroPhase(bands[k], n, split);
  });
  for (let k = bands.length - 1; k > 0; k--) {
    const upper = bands[k];
    const lower = bands[k - 1];
    for (let i = 0; i < n; i++) upper[i] -= lower[i];
  }
}

function bandPowers(work: BandBuffers, a: number, b: number): number[] {
  return BANDS.map((_spec, k) => {
    let sum = 0;
    for (const channel of work) {
      const band = channel[k];
      for (let i = a; i < b; i++) sum += band[i] * band[i];
    }
    return sum / ((b - a) * work.length);
  });
}

function applyGains(work: BandBuffers, out: readonly Float32Array[], a: number, b: number, offset: number, g0: readonly number[], g1: readonly number[]): void {
  work.forEach((bands, c) => {
    const target = out[c];
    bands.forEach((band, k) => {
      const step = (g1[k] - g0[k]) / HOP;
      for (let i = a; i < b; i++) target[i] += band[i - offset] * (g0[k] + step * (i - a + 1));
    });
  });
}

/** Applies `gain` and keeps every sample under `ceiling`, easing down just before each peak. */
function limit(channels: readonly Float32Array[], gain: number, ceiling: number): Int16Array[] {
  const length = channels[0].length;
  const hops = Math.ceil(length / HOP);
  const needed = new Float32Array(hops).fill(1);
  for (let k = 0; k < hops; k++) {
    let peak = 0;
    for (const ch of channels) for (let i = k * HOP; i < Math.min(length, (k + 1) * HOP); i++) peak = Math.max(peak, Math.abs(ch[i]));
    if (peak * gain > ceiling) needed[k] = ceiling / (peak * gain);
  }
  const smooth = smoothLimiterGain(needed);
  return channels.map((ch) => {
    const out = new Int16Array(length);
    for (let i = 0; i < length; i++) {
      // Hop values sit at hop centres; interpolate between the two nearest.
      const p = (i + 0.5) / HOP - 0.5;
      const k = Math.max(0, Math.floor(p));
      const g = smooth[k] + (smooth[Math.min(hops - 1, k + 1)] - smooth[k]) * Math.max(0, p - k);
      out[i] = toInt16(ch[i] * gain * g);
    }
    return out;
  });
}

/** Windowed minimum followed by an average over a smaller window, so the result never exceeds what a peak needs. */
function smoothLimiterGain(needed: Float32Array): Float32Array {
  const at = (v: Float32Array, k: number): number => v[clamp(k, 0, v.length - 1)];
  const lowest = needed.map((_v, k) => {
    let m = 1;
    for (let j = -LIMITER_HOPS - 1; j <= LIMITER_HOPS + 1; j++) m = Math.min(m, at(needed, k + j));
    return m;
  });
  return lowest.map((_v, k) => {
    let sum = 0;
    for (let j = -LIMITER_HOPS; j <= LIMITER_HOPS; j++) sum += at(lowest, k + j);
    return sum / (2 * LIMITER_HOPS + 1);
  });
}
