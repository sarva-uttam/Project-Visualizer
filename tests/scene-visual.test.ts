import { describe, expect, test } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, artworkRect, parseScene, waveformGeometry, type SceneSettings } from '../src/shared/scene.ts';
import { analyseTrack } from '../src/shared/track.ts';
import { composeFrame, drawBase, vignetteTop, type DrawContext, type ImageLike } from '../src/shared/draw.ts';
import { trademarkRect } from '../src/shared/overlay.ts';
import { toPcm, voice } from './voice.ts';
import { registerOverlayFont } from '../server/fonts.ts';

describe('scene layout', () => {
  test('the waves span 96% of the width by default, centred, one third up from the bottom', () => {
    const g = waveformGeometry(DEFAULT_SCENE.waveform);
    expect(g.x1 - g.x0).toBeCloseTo(CANVAS_WIDTH * 0.96, 6);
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
    expect(parseScene({ background: 'artwork' }).background).toBe('artwork');
    expect(parseScene({ background: 'pink' }).background).toBe('black');
  });
});

describe('frame drawing', () => {
  registerOverlayFont();
  const visual = analyseTrack(toPcm(voice(140, 0.3, 2)));
  const render = (scene: SceneSettings, t: number, trademark: unknown = null, artwork: unknown = null): Uint8ClampedArray => {
    const base = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    drawBase(base.getContext('2d') as unknown as DrawContext<ImageLike>, scene, artwork as ImageLike | null, trademark as ImageLike | null);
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

  test('the waves swing in the middle and settle into the straight line at the sides', () => {
    const g = waveformGeometry(scene.waveform);
    const data = render(scene, 1.5);
    const swing = (x0: number, x1: number): number => {
      let far = 0;
      for (let x = x0; x < x1; x++) for (let d = 8; d <= g.amplitude; d++) if (Math.max(px(data, x, y - d)[0], px(data, x, y + d)[0]) > 100) far = Math.max(far, d);
      return far;
    };
    expect(swing(300, 780)).toBeGreaterThan(40);
    expect(swing(0, 40)).toBe(0);
    expect(swing(1040, 1080)).toBe(0);
    expect(swing(300, 780)).toBeLessThanOrEqual(g.amplitude);
  });

  test('green screen: dark green at the bottom, plain from the waves up, and even everywhere with the vignette off', () => {
    const green: SceneSettings = { ...DEFAULT_SCENE, background: 'green' };
    const g = waveformGeometry(green.waveform);
    const on = render(green, 0);
    expect(px(on, 540, CANVAS_HEIGHT - 2)[1]).toBeLessThan(110);
    expect(vignetteTop(green)).toBeGreaterThan(g.y + g.amplitude);
    expect(px(on, 540, Math.floor(vignetteTop(green)) - 2)).toEqual([0, 177, 64]);
    const off = render({ ...green, vignette: 0 }, 0);
    for (const yy of [2, 900, 1500, CANVAS_HEIGHT - 2]) expect(px(off, 540, yy)).toEqual([0, 177, 64]);
    expect(trademarkRect(400, 200).y).toBeGreaterThan(g.y + g.amplitude);
  });

  test('artwork only shows when it is the chosen background', () => {
    const art = createCanvas(108, 192);
    const a = art.getContext('2d');
    a.fillStyle = '#3366AA';
    a.fillRect(0, 0, 108, 192);
    expect(px(render({ ...scene, background: 'artwork' }, 0, null, art), 540, 300)).toEqual([51, 102, 170]);
    expect(px(render({ ...scene, background: 'green' }, 0, null, art), 540, 300)).toEqual([0, 177, 64]);
    expect(px(render({ ...scene, background: 'artwork' }, 0), 540, 300)).toEqual([0, 0, 0]);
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
