// Integration: process the synthetic conversation with real FFmpeg filters
// and measure pitch, level and untouched regions.
import { beforeAll, describe, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpeg } from '../server/ffmpeg.ts';
import { renderProcessed, SliceCache } from '../server/audio/process.ts';
import { activeRms, estimateF0 } from '../server/audio/dsp.ts';
import { FIXTURE_PAUSE, FIXTURE_TURNS, FIXTURE_VOICES, writeFixture } from '../scripts/make-fixture.ts';
import type { Segment } from '../src/shared/segments.ts';
import type { Speaker } from '../src/shared/speakers.ts';

const SR = 48000;
let original: Float32Array;

const SPEAKER_OF: Record<string, string | null> = { host: 'host', guestA: 'g1', guestB: 'g2', overlap: 'host' };
const segments: Segment[] = FIXTURE_TURNS.map((t, i) => ({
  id: `s${i}`,
  start: t.start,
  end: t.end,
  speakerId: SPEAKER_OF[t.speaker],
  overlap: t.speaker === 'overlap',
}));

const speakers = (over: Partial<Record<'g1' | 'g2', Record<string, unknown>>> = {}): Speaker[] => [
  { id: 'host', role: 'host', name: 'Host', broadcast: true, bypass: false },
  { id: 'g1', role: 'guest', name: 'A', preset: 'man', intensity: 1, bypass: false, ...over.g1 } as Speaker,
  { id: 'g2', role: 'guest', name: 'B', preset: 'woman', intensity: 1, bypass: false, ...over.g2 } as Speaker,
];

const maxDiff = (x: Float32Array, y: Float32Array, a: number, b: number): number => {
  let d = 0;
  for (let i = Math.round(a * SR); i < Math.round(b * SR); i++) d = Math.max(d, Math.abs(x[i] - y[i]));
  return d;
};
const db = (v: number): number => 20 * Math.log10(v);
const render = (sp: Speaker[], segs: readonly Segment[], cache = new SliceCache()) =>
  renderProcessed({ sampleRate: SR, channels: [original] }, original, sp, segs, cache);

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cv-proc-'));
  const mp3 = await writeFixture(dir);
  const { stdout } = await ffmpeg(['-i', mp3, '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1']);
  original = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
});

describe('renderProcessed on the fixture conversation', () => {
  test('preserves total length (timing)', async () => {
    const r = await render(speakers(), segments);
    expect(r.channels[0].length).toBe(original.length);
  });

  test('guest presets move pitch by the planned modest amount; host pitch is unchanged', async () => {
    const r = await render(speakers(), segments);
    const out = r.channels[0];
    const g1 = r.analysis.find((a) => a.speakerId === 'g1')!;
    const g2 = r.analysis.find((a) => a.speakerId === 'g2')!;
    expect(Math.abs(g1.detectedF0! - FIXTURE_VOICES.guestA.f0)).toBeLessThan(6);
    expect(Math.abs(g2.detectedF0! - FIXTURE_VOICES.guestB.f0)).toBeLessThan(6);
    for (const seg of segments.filter((s) => !s.overlap)) {
      const before = estimateF0(original, SR, [[seg.start, seg.end]])!;
      const after = estimateF0(out, SR, [[seg.start, seg.end]])!;
      const semis = 12 * Math.log2(after / before);
      if (seg.speakerId === 'g1') expect(Math.abs(semis - g1.shift!.pitchSemitones)).toBeLessThan(0.3);
      if (seg.speakerId === 'g2') expect(Math.abs(semis - g2.shift!.pitchSemitones)).toBeLessThan(0.3);
      if (seg.speakerId === 'host') expect(Math.abs(semis)).toBeLessThan(0.3);
    }
  });

  test('every processed turn stays within 1 dB of its original level and nothing clips', async () => {
    const r = await render(speakers(), segments);
    const out = r.channels[0];
    for (const seg of segments) {
      const a = Math.round(seg.start * SR);
      const b = Math.round(seg.end * SR);
      expect(Math.abs(db(activeRms(out, a, b, SR)) - db(activeRms(original, a, b, SR)))).toBeLessThan(1);
    }
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThan(1);
  });

  test('pause, overlap and unassigned audio stay bit-identical to the original', async () => {
    const withGap = segments.filter((s) => s.id !== 's2'); // turn 3 left unassigned (no segment)
    const out = (await render(speakers(), withGap)).channels[0];
    expect(maxDiff(original, out, FIXTURE_PAUSE.start + 0.05, FIXTURE_PAUSE.end - 0.05)).toBe(0);
    const overlap = FIXTURE_TURNS.find((t) => t.speaker === 'overlap')!;
    expect(maxDiff(original, out, overlap.start + 0.02, overlap.end - 0.02)).toBe(0);
    const removed = FIXTURE_TURNS[2];
    expect(maxDiff(original, out, removed.start + 0.02, removed.end - 0.02)).toBe(0);
  });

  test('bypass leaves a guest in the original voice', async () => {
    const r = await render(speakers({ g1: { bypass: true } }), segments);
    const t = FIXTURE_TURNS[1];
    expect(maxDiff(original, r.channels[0], t.start + 0.02, t.end - 0.02)).toBe(0);
  });

  test('reassigning a turn changes that turn only', async () => {
    const cache = new SliceCache();
    const first = await render(speakers(), segments, cache);
    const moved = segments.map((s) => (s.id === 's1' ? { ...s, speakerId: 'g2' } : s));
    const second = await render(speakers(), moved, cache);
    const t = FIXTURE_TURNS[1];
    const f1 = estimateF0(first.channels[0], SR, [[t.start, t.end]])!;
    const f2 = estimateF0(second.channels[0], SR, [[t.start, t.end]])!;
    expect(f2).toBeGreaterThan(f1); // now the Woman preset instead of Man
    expect(maxDiff(first.channels[0], second.channels[0], 0.6, 3.9)).toBe(0); // host turn unchanged
  });
});
