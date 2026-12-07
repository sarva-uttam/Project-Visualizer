// Synthetic speech-like sounds for tests.
import type { Pcm16 } from '../src/shared/wav.ts';

export const RATE = 48000;

/** Deterministic noise in -1..1. */
export function noise(seed = 1): () => number {
  let a = seed;
  return () => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return a / 2 ** 31 - 1;
  };
}

/** Buzzy voice: harmonics of f0 that get weaker with frequency, in syllables of 0.25 s. */
export function voice(f0: number, amplitude: number, seconds: number): Float32Array {
  const harmonics = Math.floor(6000 / f0);
  return new Float32Array(Math.round(seconds * RATE)).map((_v, i) => {
    let sum = 0;
    for (let h = 1; h <= harmonics; h++) sum += Math.sin((2 * Math.PI * f0 * h * i) / RATE) / h ** 1.3;
    return amplitude * sum * (0.65 - 0.35 * Math.cos((2 * Math.PI * 4 * i) / RATE));
  });
}

/** High-passed noise, like a long S. */
export function hiss(amplitude: number, seconds: number): Float32Array {
  const next = noise(7);
  let last = 0;
  return new Float32Array(Math.round(seconds * RATE)).map(() => {
    const v = next();
    const out = (v - last) * 0.5 * amplitude;
    last = v;
    return out;
  });
}

export const silence = (seconds: number): Float32Array => new Float32Array(Math.round(seconds * RATE));

export function toPcm(...parts: Float32Array[]): Pcm16 {
  return { sampleRate: RATE, channels: [Int16Array.from(parts.flatMap((p) => Array.from(p, (v) => Math.round(Math.max(-1, Math.min(0.9999, v)) * 32768))))] };
}

export function rmsDb(x: ArrayLike<number>, from = 0, to = x.length, scale = 1 / 32768): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += (x[i] * scale) ** 2;
  return 10 * Math.log10(sum / (to - from) + 1e-14);
}
