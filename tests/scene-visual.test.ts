import { describe, expect, test } from 'vitest';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, artworkRect, parseScene, waveformGeometry } from '../src/shared/scene.ts';
import { buildVisualData, deserializeVisual, envelopeAt, sampleWaveform, serializeVisual } from '../src/shared/visual.ts';

describe('scene layout', () => {
  test('default waveform is one third wide, centred, one third up from the bottom', () => {
    const g = waveformGeometry(DEFAULT_SCENE.waveform);
    expect(g.x1 - g.x0).toBeCloseTo(CANVAS_WIDTH / 3, 6);
    expect((g.x0 + g.x1) / 2).toBeCloseTo(CANVAS_WIDTH / 2, 6);
    expect(g.y).toBeCloseTo(CANVAS_HEIGHT * (2 / 3), 6);
  });

  test('artwork always covers the 9:16 canvas, at any zoom and pan', () => {
    for (const [w, h] of [[1600, 1200], [800, 2400], [1080, 1920]]) {
      for (const zoom of [1, 2.5]) {
        for (const off of [-1, 0, 1]) {
          const r = artworkRect(w, h, { zoom, offsetX: off, offsetY: -off });
          expect(r.x).toBeLessThanOrEqual(1e-6);
          expect(r.y).toBeLessThanOrEqual(1e-6);
          expect(r.x + r.width).toBeGreaterThanOrEqual(CANVAS_WIDTH - 1e-6);
          expect(r.y + r.height).toBeGreaterThanOrEqual(CANVAS_HEIGHT - 1e-6);
        }
      }
    }
  });

  test('offset +1 shows the right-hand edge of a wide image', () => {
    const r = artworkRect(1600, 1200, { zoom: 1, offsetX: 1, offsetY: 0 });
    expect(r.x + r.width).toBeCloseTo(CANVAS_WIDTH, 6);
  });

  test('parseScene clamps values and rejects bad colours', () => {
    const s = parseScene({ background: 'green', vignette: 5, waveform: { color: 'red; x', widthFraction: 0 } });
    expect(s.background).toBe('green');
    expect(s.vignette).toBe(1);
    expect(s.waveform.color).toBe(DEFAULT_SCENE.waveform.color);
    expect(s.waveform.widthFraction).toBe(0.1);
    expect(parseScene(null)).toEqual(DEFAULT_SCENE);
  });
});

describe('waveform data', () => {
  const sr = 48000;
  // 1 s of 150 Hz tone, 1 s of silence, 1 s of tone.
  const signal = new Float32Array(sr * 3).map((_v, i) => (i < sr || i >= 2 * sr ? 0.2 * Math.sin((2 * Math.PI * 150 * i) / sr) : 0));
  const visual = buildVisualData(signal, sr);

  test('line is exactly flat during silence (after the release) and moves during sound', () => {
    expect(Array.from(sampleWaveform(visual, 1.8, 160)).every((v) => v === 0)).toBe(true);
    const loud = sampleWaveform(visual, 0.5, 160);
    expect(Math.max(...Array.from(loud, Math.abs))).toBeGreaterThan(0.5);
  });

  test('ends taper to the centre line and peak equals the loudness level', () => {
    const v = sampleWaveform(visual, 0.5, 160);
    expect(v[0]).toBeCloseTo(0, 6);
    expect(v[159]).toBeCloseTo(0, 6);
    expect(Math.max(...Array.from(v, Math.abs))).toBeCloseTo(envelopeAt(visual, 0.5), 5);
  });

  test('reacts quickly at speech onset (within one 30 fps frame)', () => {
    expect(envelopeAt(visual, 2.0 + 1 / 30)).toBeGreaterThan(0.3);
  });

  test('is deterministic: same time gives the same shape', () => {
    expect(sampleWaveform(visual, 0.4, 64)).toEqual(sampleWaveform(visual, 0.4, 64));
  });

  test('serialises losslessly and rejects corrupt data', () => {
    const round = deserializeVisual(serializeVisual(visual));
    expect(round.duration).toBe(visual.duration);
    expect(round.env).toEqual(visual.env);
    expect(round.bands).toEqual(visual.bands);
    expect(() => deserializeVisual(new Uint8Array(10))).toThrow();
    expect(() => deserializeVisual(serializeVisual(visual).slice(0, 100))).toThrow();
  });
});
