// Second-order filters (RBJ audio EQ cookbook) and zero-phase filtering.

export interface Biquad {
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
}

export type FilterKind = 'lowpass' | 'highpass' | 'peak' | 'lowshelf' | 'highshelf';

export function biquad(kind: FilterKind, frequency: number, sampleRate: number, q = Math.SQRT1_2, gainDb = 0): Biquad {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const A = 10 ** (gainDb / 40);
  const norm = (b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Biquad => ({ b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 });
  const k = 2 * Math.sqrt(A) * alpha;
  switch (kind) {
    case 'lowpass':
      return norm((1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
    case 'highpass':
      return norm((1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
    case 'peak':
      return norm(1 + alpha * A, -2 * cos, 1 - alpha * A, 1 + alpha / A, -2 * cos, 1 - alpha / A);
    case 'lowshelf':
      return norm(A * (A + 1 - (A - 1) * cos + k), 2 * A * (A - 1 - (A + 1) * cos), A * (A + 1 - (A - 1) * cos - k), A + 1 + (A - 1) * cos + k, -2 * (A - 1 + (A + 1) * cos), A + 1 + (A - 1) * cos - k);
    case 'highshelf':
      return norm(A * (A + 1 + (A - 1) * cos + k), -2 * A * (A - 1 + (A + 1) * cos), A * (A + 1 + (A - 1) * cos - k), A + 1 - (A - 1) * cos + k, 2 * (A - 1 - (A + 1) * cos), A + 1 - (A - 1) * cos - k);
  }
}

/** One running filter; `step` takes and returns a sample. */
export function runner(f: Biquad): (x: number) => number {
  let z1 = 0;
  let z2 = 0;
  return (x) => {
    const y = f.b0 * x + z1;
    z1 = f.b1 * x - f.a1 * y + z2;
    z2 = f.b2 * x - f.a2 * y;
    return y;
  };
}

/**
 * Filters a work buffer in place, forwards and then backwards. The two passes
 * cancel each other's phase shift, so the result stays aligned with the input
 * (and the two can be mixed without hollow, comb-filtered sound). Each
 * filter's gain in dB therefore counts twice.
 */
export function filterZeroPhase(x: Float32Array, length: number, filters: readonly Biquad[]): void {
  for (let i = 0; i < filters.length; i += 2) {
    const second = filters[i + 1] ?? IDENTITY;
    pass(x, filters[i], second, 0, length, 1);
    pass(x, filters[i], second, length - 1, -1, -1);
  }
}

const IDENTITY: Biquad = { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };

/** Two filters per pass: the processor overlaps their work, which is far quicker than two passes. */
function pass(x: Float32Array, f: Biquad, g: Biquad, from: number, to: number, step: number): void {
  const { b0, b1, b2, a1, a2 } = f;
  const { b0: d0, b1: d1, b2: d2, a1: c1, a2: c2 } = g;
  let z1 = 0;
  let z2 = 0;
  let w1 = 0;
  let w2 = 0;
  for (let i = from; i !== to; i += step) {
    const v = x[i];
    const y = b0 * v + z1;
    z1 = b1 * v - a1 * y + z2;
    z2 = b2 * v - a2 * y;
    const u = d0 * y + w1;
    w1 = d1 * y - c1 * u + w2;
    w2 = d2 * y - c2 * u;
    x[i] = u;
  }
}
