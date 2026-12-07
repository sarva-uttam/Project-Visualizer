// Shape of the radio waves at time t: thin layered curves that leave the
// centre and settle into a straight line toward the sides. A pure function of
// the audio data and t.
//
//   loudness           → height, and how fast the waves travel
//   voice pitch        → spacing (higher voice, tighter waves)
//   mouth resonances   → extra bends in the curves
//   S, T, F sounds     → fine ripple
//   sudden consonants  → the layers spread apart
import { smoothstep } from './math.ts';
import { valueAt, type VisualData } from './visual.ts';

/** Waves across the active width at a neutral (150 Hz) pitch. */
const BASE_CYCLES = 3.4;
/** Seconds a sound needs to travel from the centre to the sides. */
const SPREAD_SECONDS = 0.22;
const RIPPLE_CYCLES = 21;
/** Above 1, quiet speech stays clearly lower than loud speech. */
const HEIGHT_CURVE = 1.7;
/** Distance between drawn points, in output pixels. */
export const POINT_STEP = 4;

export interface WaveLayer {
  /** -1..1 position in the stack; 0 is the main line. */
  readonly offset: number;
  readonly opacity: number;
}

export const WAVE_LAYERS: readonly WaveLayer[] = [
  { offset: -1, opacity: 0.3 },
  { offset: 1, opacity: 0.3 },
  { offset: -0.66, opacity: 0.45 },
  { offset: 0.66, opacity: 0.45 },
  { offset: -0.33, opacity: 0.65 },
  { offset: 0.33, opacity: 0.65 },
  { offset: 0, opacity: 1 },
];

interface WavePoint {
  /** -1..1 across the active width. */
  readonly u: number;
  readonly height: number;
  readonly body: number;
  readonly bend: number;
  readonly ripple: number;
  readonly spread: number;
}

const FLAT_POINT = { height: 0, body: 0, bend: 0, ripple: 0, spread: 0 } as const;

/** What the audio was doing when the sound now at position u left the centre. */
function pointAt(visual: VisualData, t: number, u: number): WavePoint {
  const then = t - Math.abs(u) * SPREAD_SECONDS;
  const level = then < 0 ? 0 : valueAt(visual.level, then);
  if (level === 0) return { u, ...FLAT_POINT };
  const [body, bend, ripple] = visual.bands.map((b) => valueAt(b, then));
  return { u, height: level ** HEIGHT_CURVE * smoothstep((1 - Math.abs(u)) / 0.85), body, bend, ripple, spread: valueAt(visual.onset, then) };
}

/**
 * Vertical position (-1..1) of every layer at `points` + 1 evenly spaced
 * places across the active width. All zeros in silence.
 */
export function waveShape(visual: VisualData | null, t: number, points: number): Float32Array[] {
  const curves = WAVE_LAYERS.map(() => new Float32Array(points + 1));
  if (!visual) return curves;
  const now = Math.max(0, Math.min(visual.duration, Number.isFinite(t) ? t : 0));
  const k = Math.PI * BASE_CYCLES * 2 ** valueAt(visual.pitch, now);
  const phase = valueAt(visual.phase, now);
  for (let i = 0; i <= points; i++) {
    const p = pointAt(visual, now, (2 * i) / points - 1);
    if (p.height === 0) continue;
    WAVE_LAYERS.forEach(({ offset }, n) => {
      const shift = offset * (0.9 + 0.9 * p.spread);
      const size = 1 - 0.6 * Math.abs(offset);
      const main = (0.35 + 0.65 * p.body) * Math.sin(k * p.u - phase + shift);
      const bend = 0.45 * p.bend * Math.sin(2.3 * k * p.u + 1.4 * phase + 2.2 * offset);
      // Vowels have some treble too; only show it as ripple when the voice itself is not sounding.
      const ripple = 0.65 * p.ripple * (1 - 0.8 * p.body) * Math.sin(Math.PI * RIPPLE_CYCLES * p.u - 2.6 * phase + 1.8 * offset);
      curves[n][i] = p.height * Math.tanh(0.95 * size * (1 + 0.3 * p.spread) * (main + bend + ripple));
    });
  }
  return curves;
}
