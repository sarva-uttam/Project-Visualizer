// Integrated loudness in LUFS (ITU-R BS.1770-4: K-weighting, 400 ms blocks
// with 75% overlap, absolute and relative gates), for 48 kHz audio.
import { powerToDb } from '../math.ts';

const STEP_SAMPLES = 4800; // 100 ms
const STEPS_PER_BLOCK = 4;
const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = -10;
const OFFSET = -0.691;
const SHELF = { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: 0.73248077421585 };
/** Numerator is 1, -2, 1. */
const HIGHPASS = { a1: -1.99004745483398, a2: 0.99007225036621 };

/** Returns -Infinity for silence. `scale` converts stored samples to the -1..1 range. */
export function integratedLoudness(channels: ReadonlyArray<ArrayLike<number>>, scale = 1): number {
  const steps = new Float64Array(Math.floor(channels[0].length / STEP_SAMPLES));
  for (const ch of channels) addChannel(ch, scale, steps);
  const blocks: number[] = [];
  for (let s = 0; s + STEPS_PER_BLOCK <= steps.length; s++) blocks.push((steps[s] + steps[s + 1] + steps[s + 2] + steps[s + 3]) / STEPS_PER_BLOCK);
  const mean = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
  const loud = blocks.filter((p) => OFFSET + powerToDb(p) > ABSOLUTE_GATE);
  if (loud.length === 0) return -Infinity;
  const gate = OFFSET + powerToDb(mean(loud)) + RELATIVE_GATE;
  return OFFSET + powerToDb(mean(loud.filter((p) => OFFSET + powerToDb(p) > gate)));
}

/** Adds the K-weighted power of one channel to each 100 ms step. */
function addChannel(ch: ArrayLike<number>, scale: number, steps: Float64Array): void {
  let [z1, z2, w1, w2] = [0, 0, 0, 0];
  for (let s = 0; s < steps.length; s++) {
    let sum = 0;
    for (let i = s * STEP_SAMPLES; i < (s + 1) * STEP_SAMPLES; i++) {
      const x = ch[i] * scale;
      const u = SHELF.b0 * x + z1;
      z1 = SHELF.b1 * x - SHELF.a1 * u + z2;
      z2 = SHELF.b2 * x - SHELF.a2 * u;
      const y = u + w1;
      w1 = -2 * u - HIGHPASS.a1 * y + w2;
      w2 = u - HIGHPASS.a2 * y;
      sum += y * y;
    }
    steps[s] += sum / STEP_SAMPLES;
  }
}
