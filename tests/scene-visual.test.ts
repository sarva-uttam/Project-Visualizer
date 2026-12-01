import { describe, expect, test } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, artworkRect, parseScene, waveformGeometry, type SceneSettings } from '../src/shared/scene.ts';
import { buildVisualData, deserializeVisual, envelopeAt, serializeVisual, type VisualData } from '../src/shared/visual.ts';
import { composeFrame, drawBase, waveformBars, type DrawContext, type ImageLike } from '../src/shared/draw.ts';
import { registerOverlayFont } from '../server/fonts.ts';

describe('scene layout', () => {
  test('default timeline spans 90% of the width, centred, one third up from the bottom', () => {
    const g = waveformGeometry(DEFAULT_SCENE.waveform);
    expect(g.x1 - g.x0).toBeCloseTo(CANVAS_WIDTH * 0.9, 6);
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
    expect(s.waveform.widthFraction).toBe(0.3);
    expect(parseScene(null)).toEqual(DEFAULT_SCENE);
    // Projects saved with the old one-third default move to the new timeline width.
    expect(parseScene({ waveform: { widthFraction: 1 / 3 } }).waveform.widthFraction).toBe(0.9);
  });
});

describe('visual data', () => {
  const sr = 48000;
  const signalA = new Float32Array(sr * 3).map((_v, i) => (i < sr || i >= 2 * sr ? 0.2 * Math.sin((2 * Math.PI * 150 * i) / sr) : 0));
  const visualA = buildVisualData(signalA, sr);

  test('loudness envelope reacts at speech onset within one 30 fps frame and is 0 in silence', () => {
    expect(envelopeAt(visualA, 2.0 + 1 / 30)).toBeGreaterThan(0.3);
    expect(envelopeAt(visualA, 1.8)).toBe(0);
  });

  test('serialises losslessly and rejects corrupt data', () => {
    const round = deserializeVisual(serializeVisual(visualA));
    expect(round.duration).toBe(visualA.duration);
    expect(round.env).toEqual(visualA.env);
    expect(round.pcm).toEqual(visualA.pcm);
    expect(round.reference).toBeCloseTo(visualA.reference, 6);
    expect(() => deserializeVisual(new Uint8Array(10))).toThrow();
    expect(() => deserializeVisual(serializeVisual(visualA).slice(0, 100))).toThrow();
  });
});

describe('frame drawing', () => {
  registerOverlayFont();
  const sr = 48000;
  const speech = new Float32Array(sr * 2).map((_v, i) => 0.3 * Math.sin((2 * Math.PI * 140 * i) / sr) * (1 + 0.5 * Math.sin((2 * Math.PI * 9 * i) / sr)));
  const visual: VisualData = buildVisualData(speech, sr);
  const render = (scene: SceneSettings, t: number, trademark: unknown = null): Uint8ClampedArray => {
    const base = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    drawBase(base.getContext('2d') as unknown as DrawContext<ImageLike>, scene, null, trademark as unknown as ImageLike | null);
    const frame = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    const ctx = frame.getContext('2d');
    composeFrame(ctx as unknown as DrawContext<unknown>, base as unknown, scene, visual, t);
    return ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
  };
  const px = (data: Uint8ClampedArray, x: number, y: number): number[] => Array.from(data.slice((y * CANVAS_WIDTH + x) * 4, (y * CANVAS_WIDTH + x) * 4 + 3));
  const scene: SceneSettings = { ...DEFAULT_SCENE, vignette: 0 };
  const y = Math.round(waveformGeometry(scene.waveform).y);

  test('the line touches both canvas edges in the line colour', () => {
    const data = render(scene, 0.5);
    expect(px(data, 0, y)).toEqual([255, 255, 255]);
    expect(px(data, CANVAS_WIDTH - 1, y)).toEqual([255, 255, 255]);
    expect(px(data, CANVAS_WIDTH / 2, y - 200)).toEqual([0, 0, 0]);
  });

  test('outside the moving timeline the line is straight', () => {
    const bars = waveformBars(scene, visual, 1.5);
    expect(Math.max(...bars.map((b) => b.value))).toBeGreaterThan(0.3);
    const data = render(scene, 1.5);
    const g = waveformGeometry(scene.waveform);
    for (const x of [10, Math.floor(g.x0) - 12, Math.ceil(g.x1) + 12, CANVAS_WIDTH - 10]) {
      expect(px(data, x, y)).toEqual([255, 255, 255]);
      expect(Math.max(...px(data, x, y - 12))).toBeLessThan(20); // only the faint glow, no displacement
    }
  });

  test('text sits at the top left and a trademark at the bottom right, both inside the canvas', () => {
    const mark = createCanvas(300, 150);
    const m = mark.getContext('2d');
    m.fillStyle = '#FF0000';
    m.fillRect(0, 0, 300, 150);
    const data = render({ ...scene, text: 'Hello\nWorld' }, 1.5, mark);
    const lit = (x0: number, y0: number, x1: number, y1: number): number => {
      let n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) if (px(data, xx, yy)[0] > 128) n++;
      return n;
    };
    expect(lit(60, 60, 500, 220)).toBeGreaterThan(500); // text block
    expect(lit(0, 0, 60, 60)).toBe(0); // inset from both edges
    // Default opacity 85% over the black background.
    expect(px(data, CANVAS_WIDTH - 64 - 10, CANVAS_HEIGHT - 64 - 10)).toEqual([217, 0, 0]);
    expect(px(data, CANVAS_WIDTH - 30, CANVAS_HEIGHT - 30)).toEqual([0, 0, 0]);
    expect(lit(CANVAS_WIDTH / 2 - 100, 60, CANVAS_WIDTH / 2 + 100, 160) + lit(0, CANVAS_HEIGHT - 60, CANVAS_WIDTH, CANVAS_HEIGHT)).toBe(0);
  });

  test('trademark opacity: 100% is the image itself, 0% hides it, transparency is kept', () => {
    const mark = createCanvas(300, 150);
    const m = mark.getContext('2d');
    m.fillStyle = '#FF0000';
    m.fillRect(150, 0, 150, 150); // right half opaque red, left half transparent
    const at = (opacity: number): { solid: number[]; clear: number[] } => {
      const data = render({ ...scene, trademarkOpacity: opacity }, 1.5, mark);
      return { solid: px(data, CANVAS_WIDTH - 64 - 10, CANVAS_HEIGHT - 64 - 10), clear: px(data, CANVAS_WIDTH - 64 - 190, CANVAS_HEIGHT - 64 - 10) };
    };
    expect(at(1).solid).toEqual([255, 0, 0]);
    expect(at(0.5).solid[0]).toBeGreaterThan(120);
    expect(at(0.5).solid[0]).toBeLessThan(135);
    expect(at(0).solid).toEqual([0, 0, 0]);
    for (const o of [1, 0.85]) expect(at(o).clear).toEqual([0, 0, 0]); // transparent part stays transparent
  });

  test('parseScene: trademark opacity defaults to 85% (also for older saved scenes) and is clamped', () => {
    expect(DEFAULT_SCENE.trademarkOpacity).toBe(0.85);
    expect(parseScene({ background: 'green' }).trademarkOpacity).toBe(0.85);
    expect(parseScene({ trademarkOpacity: 1 }).trademarkOpacity).toBe(1);
    expect(parseScene({ trademarkOpacity: 3 }).trademarkOpacity).toBe(1);
    expect(parseScene({ trademarkOpacity: -1 }).trademarkOpacity).toBe(0);
    expect(parseScene({ trademarkOpacity: 'x' }).trademarkOpacity).toBe(0.85);
  });
});
