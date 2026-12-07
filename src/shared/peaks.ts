// Detailed overview of the imported recording for the editing timeline.
import { INT16_SCALE, type Pcm16 } from './wav.ts';

export const PEAK_SAMPLES = 96; // one value per 2 ms at 48 kHz

/** Loudest sample of each 2 ms slice, 0..255. */
export function timelinePeaks(audio: Pcm16): Uint8Array {
  const length = audio.channels[0].length;
  const out = new Uint8Array(Math.ceil(length / PEAK_SAMPLES));
  for (const ch of audio.channels) {
    for (let k = 0; k < out.length; k++) {
      let peak = 0;
      for (let i = k * PEAK_SAMPLES; i < Math.min(length, (k + 1) * PEAK_SAMPLES); i++) peak = Math.max(peak, Math.abs(ch[i]));
      out[k] = Math.max(out[k], Math.min(255, Math.round((peak / INT16_SCALE) * 255)));
    }
  }
  return out;
}
