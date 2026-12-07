// Voice pitch (fundamental frequency) by normalised autocorrelation. Returns
// 0 wherever no clear pitch is found, e.g. in S and T sounds or noise.

export const PITCH_RATE = 8000; // sample rate this works on
const WINDOW = 320; // 40 ms
const MIN_LAG = Math.floor(PITCH_RATE / 400);
const MAX_LAG = Math.ceil(PITCH_RATE / 65);
/** How periodic the sound must be (1 = perfectly) to trust the pitch. */
const MIN_CONFIDENCE = 0.65;
/** The shortest period within this share of the best one wins, which avoids octave-too-low errors. */
const FIRST_PEAK_SHARE = 0.88;

export function pitchAt(x: Float32Array, centre: number): number {
  const start = centre - ((WINDOW + MAX_LAG) >> 1);
  if (start < 0 || start + WINDOW + MAX_LAG + 1 >= x.length) return 0;
  const r = new Float64Array(MAX_LAG + 2);
  let e0 = 0;
  for (let i = 0; i < WINDOW; i++) e0 += x[start + i] ** 2;
  let e1 = 0;
  for (let i = 0; i < WINDOW; i++) e1 += x[start + MIN_LAG - 1 + i] ** 2;
  if (e0 < 1e-9) return 0;
  let best = 0;
  for (let lag = MIN_LAG - 1; lag <= MAX_LAG + 1; lag++) {
    let dot = 0;
    for (let i = 0; i < WINDOW; i++) dot += x[start + i] * x[start + i + lag];
    r[lag] = dot / Math.sqrt(e0 * e1 + 1e-18);
    if (lag >= MIN_LAG && lag <= MAX_LAG) best = Math.max(best, r[lag]);
    e1 = Math.max(0, e1 + x[start + lag + WINDOW] ** 2 - x[start + lag] ** 2);
  }
  if (best < MIN_CONFIDENCE) return 0;
  for (let lag = MIN_LAG; lag <= MAX_LAG; lag++) {
    if (r[lag] < best * FIRST_PEAK_SHARE || r[lag] < r[lag - 1] || r[lag] < r[lag + 1]) continue;
    const bend = r[lag - 1] - 2 * r[lag] + r[lag + 1];
    return PITCH_RATE / (lag + (bend < 0 ? (0.5 * (r[lag - 1] - r[lag + 1])) / bend : 0));
  }
  return 0;
}
