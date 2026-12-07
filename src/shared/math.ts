// Small numeric helpers shared by the editor, the audio code and the renderer.

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function smoothstep(u: number): number {
  const v = clamp(u, 0, 1);
  return v * v * (3 - 2 * v);
}

export const dbToGain = (db: number): number => 10 ** (db / 20);
export const powerToDb = (power: number): number => 10 * Math.log10(power + 1e-14);

/** Value below which the given share (0..1) of the numbers lies. */
export function percentile(values: ArrayLike<number>, share: number): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
}
