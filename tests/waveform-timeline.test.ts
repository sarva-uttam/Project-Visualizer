// The scrolling recording-app timeline: data, drawing, layout and playback sync.
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, LIMITS, TIMELINE_PX_PER_SECOND, timelineLayout, waveformGeometry, type SceneSettings } from '../src/shared/scene.ts';
import { PEAK_RATE, buildVisualData, peakEnvelope, timelineBars, type TimelineBar, type VisualData } from '../src/shared/visual.ts';
import { composeFrame, drawBase, vignetteTop, waveformBars, type DrawContext, type ImageLike } from '../src/shared/draw.ts';
import { trademarkRect } from '../src/shared/overlay.ts';
import { Player } from '../src/client/player.ts';

const SR = 48000;
const layout = timelineLayout(DEFAULT_SCENE.waveform);
const tone = (hz: number, i: number): number => Math.sin((2 * Math.PI * hz * i) / SR) + 0.4 * Math.sin((2 * Math.PI * 3.1 * hz * i) / SR);

// 0–1 s loud speech-like tone, 1–2 s silence, 2–2.6 s quiet tone, 2.6–6 s loud tone again.
const signalA = new Float32Array(SR * 6).map((_v, i) => {
  const t = i / SR;
  if (t < 1 || t >= 2.6) return 0.25 * tone(150, i);
  if (t >= 2 && t < 2.6) return 0.05 * tone(150, i);
  return 0;
});
// Same length and level, but with a syllable-like 4 Hz rhythm (gaps between bursts).
const signalB = new Float32Array(SR * 6).map((_v, i) => {
  const t = i / SR;
  const gate = Math.sin(2 * Math.PI * 4 * t) > -0.2 ? 1 : 0;
  return t < 1 || t >= 2 ? 0.25 * tone(230, i) * gate : 0;
});
const visualA = buildVisualData(signalA, SR);
const visualB = buildVisualData(signalB, SR);

/** Audio time a bar shows in a frame drawn at time t. */
const barTime = (bar: TimelineBar, t: number): number => t - (layout.x1 - bar.x) / layout.pxPerSecond;
const peakAt = (v: VisualData, a: number, b: number): number => Math.max(...Array.from(peakEnvelope(v).slice(Math.round(a * PEAK_RATE), Math.round(b * PEAK_RATE))));

describe('timeline data comes only from the decoded samples', () => {
  test('1. silence gives an (exactly) flat line', () => {
    expect(peakAt(visualA, 1.2, 1.95)).toBe(0);
    const bars = timelineBars(visualA, 1.95, layout).filter((b) => barTime(b, 1.95) > 1.2);
    expect(bars.length).toBeGreaterThan(25);
    expect(bars.every((b) => b.value === 0)).toBe(true);
  });

  test('2. louder samples give taller peaks', () => {
    const loud = peakAt(visualA, 2.7, 3.5);
    const quiet = peakAt(visualA, 2.1, 2.5);
    expect(quiet).toBeGreaterThan(0.05);
    expect(loud).toBeGreaterThan(quiet * 2);
    expect(loud).toBeLessThanOrEqual(1);
  });

  test('3. different audio gives a different waveform shape at the same time', () => {
    const a = timelineBars(visualA, 0.95, layout);
    const b = timelineBars(visualB, 0.95, layout);
    expect(a.map((x) => x.x)).toEqual(b.map((x) => x.x));
    const diff = a.reduce((sum, bar, i) => sum + Math.abs(bar.value - b[i].value), 0) / a.length;
    expect(diff).toBeGreaterThan(0.1);
    // Speech pauses (the rhythm gaps in B) stay visible as near-zero bars between groups of peaks.
    const values = b.filter((bar) => barTime(bar, 0.95) > 0.3).map((bar) => bar.value);
    expect(Math.min(...values)).toBeLessThan(0.05);
    expect(Math.max(...values)).toBeGreaterThan(0.4);
  });

  test('11. no random, clock-driven or synthetic waveform source remains', () => {
    for (const file of ['src/shared/visual.ts', 'src/shared/draw.ts', 'src/client/player.ts', 'src/client/preview.ts']) {
      const code = readFileSync(file, 'utf8');
      for (const banned of ['Math.random', 'Math.sin', 'Math.cos', 'performance.now', 'Date.now']) {
        expect(code.includes(banned), `${banned} in ${file}`).toBe(false);
      }
    }
    expect(() => readFileSync('src/shared/visual.ts', 'utf8').match(/sampleWaveform|requestAnimationFrame/) === null || (() => { throw new Error('old source'); })()).not.toThrow();
  });
});

describe('timeline scrolls with the playhead', () => {
  test('history moves right to left and new audio enters at the right end', () => {
    const t = 4.5;
    const a = timelineBars(visualA, t, layout);
    const b = timelineBars(visualA, t + 0.5, layout);
    const shift = 0.5 * TIMELINE_PX_PER_SECOND;
    // Every bar in the later frame that was already on screen moved left by exactly 0.5 s × speed.
    const earlier = new Set(a.map((bar) => bar.x.toFixed(3)));
    const moved = b.filter((bar) => bar.x + shift <= layout.x1);
    expect(moved.length).toBeGreaterThan(100);
    for (const bar of moved) expect(earlier.has((bar.x + shift).toFixed(3))).toBe(true);
    // The newest bar sits at the right end and shows the audio at t.
    const newest = b[b.length - 1];
    expect(layout.x1 - newest.x).toBeLessThan(TIMELINE_PX_PER_SECOND / PEAK_RATE);
    expect(barTime(newest, t + 0.5)).toBeGreaterThan(t + 0.5 - 1 / PEAK_RATE);
    // Almost the whole width is used, not a centred blob.
    expect(b[b.length - 1].x - b[0].x).toBeGreaterThan(0.85 * CANVAS_WIDTH);
  });

  test('nothing is shown before the start of the audio', () => {
    expect(timelineBars(visualA, 0, layout)).toEqual([]);
    const early = timelineBars(visualA, 0.5, layout);
    expect(Math.min(...early.map((b) => barTime(b, 0.5)))).toBeGreaterThanOrEqual(0);
  });
});

/** Minimal stand-in for an HTMLAudioElement whose clock the test advances by hand. */
class FakeAudio extends EventTarget {
  duration = 6;
  paused = true;
  ended = false;
  playbackRate = 1;
  preload = '';
  src = '';
  private time = 0;
  get currentTime(): number {
    return this.time;
  }
  set currentTime(v: number) {
    this.time = Math.max(0, Math.min(this.duration, v));
    this.ended = false;
  }
  play(): Promise<void> {
    if (this.ended) this.currentTime = 0; // like a real element: play after the end restarts
    this.paused = false;
    this.dispatchEvent(new Event('play'));
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }
  load(): void {}
  removeAttribute(): void {}
  /** Advances the media clock by `seconds` of wall time at the current speed. */
  tick(seconds: number): void {
    if (this.paused) return;
    this.time = Math.min(this.duration, this.time + seconds * this.playbackRate);
    if (this.time >= this.duration) {
      this.ended = true;
      this.paused = true;
    }
  }
}

function setup(): { player: Player; audio: FakeAudio; frame: () => TimelineBar[] } {
  const elements: FakeAudio[] = [];
  const player = new Player(() => {
    const el = new FakeAudio();
    elements.push(el);
    return el as unknown as HTMLAudioElement;
  });
  const audio = elements[0];
  return { player, audio, frame: () => waveformBars(DEFAULT_SCENE, visualA, player.displayTime) };
}

describe('playback synchronisation (audio.currentTime is the only clock)', () => {
  test('4. waveform position follows audio.currentTime, never wall-clock time', async () => {
    const { player, audio, frame } = setup();
    await player.play();
    audio.tick(1.25);
    expect(player.displayTime).toBe(1.25);
    expect(frame()).toEqual(timelineBars(visualA, 1.25, layout));
    // Real time passes (as between animation frames) but the media clock did not move: same picture.
    const before = frame();
    await new Promise((r) => setTimeout(r, 40));
    expect(frame()).toEqual(before);
  });

  test('5. pause freezes the waveform at the exact position', async () => {
    const { player, audio, frame } = setup();
    await player.play();
    audio.tick(1.5);
    player.pause();
    const frozen = frame();
    audio.tick(2);
    await new Promise((r) => setTimeout(r, 20));
    expect(player.displayTime).toBe(1.5);
    expect(frame()).toEqual(frozen);
  });

  test('6. resume continues from the paused position without jumping', async () => {
    const { player, audio } = setup();
    await player.play();
    audio.tick(1.5);
    player.pause();
    await player.play();
    expect(player.displayTime).toBe(1.5);
    audio.tick(0.1);
    expect(player.displayTime).toBeCloseTo(1.6, 9);
  });

  test('7. seeking shows the new position immediately', async () => {
    const { player, frame } = setup();
    player.seek(3.3);
    expect(player.displayTime).toBe(3.3);
    expect(frame()).toEqual(timelineBars(visualA, 3.3, layout));
    player.seek(0.7);
    expect(frame()).toEqual(timelineBars(visualA, 0.7, layout));
  });

  test('8. playback speed changes stay in sync', async () => {
    const { player, audio, frame } = setup();
    await player.play();
    audio.tick(0.5);
    audio.playbackRate = 2;
    audio.tick(0.5); // 0.5 s of wall time at 2x = 1 s of audio
    expect(player.displayTime).toBeCloseTo(1.5, 9);
    expect(frame()).toEqual(timelineBars(visualA, audio.currentTime, layout));
  });

  test('9. replay gives exactly the same frames', async () => {
    const { player, audio, frame } = setup();
    const run = async (): Promise<TimelineBar[][]> => {
      const frames: TimelineBar[][] = [];
      await player.play();
      for (let i = 0; i < 40; i++) {
        audio.tick(1 / 30);
        frames.push(frame());
      }
      return frames;
    };
    const first = await run();
    audio.tick(20); // to the end
    await player.play(); // replay restarts from the beginning
    expect(player.displayTime).toBe(0);
    player.pause();
    player.seek(0);
    expect(await run()).toEqual(first);
  });

  test('10. the waveform stops moving at the end of playback', async () => {
    const { player, audio, frame } = setup();
    await player.play();
    audio.tick(20);
    expect(player.playing).toBe(false);
    expect(player.displayTime).toBe(6);
    const last = frame();
    audio.tick(1);
    expect(frame()).toEqual(last);
    expect(timelineBars(visualA, 99, layout)).toEqual(timelineBars(visualA, visualA.duration, layout));
  });
});

describe('layout of the timeline, vignette and trademark', () => {
  const scene: SceneSettings = { ...DEFAULT_SCENE, background: 'green' };
  const g = waveformGeometry(scene.waveform);
  const render = (s: SceneSettings, t: number): Uint8ClampedArray => {
    const base = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    drawBase(base.getContext('2d') as unknown as DrawContext<ImageLike>, s, null);
    const frame = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    const ctx = frame.getContext('2d');
    composeFrame(ctx as unknown as DrawContext<unknown>, base as unknown, s, visualA, t);
    return ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
  };
  const px = (d: Uint8ClampedArray, x: number, y: number): number[] => Array.from(d.slice((y * CANVAS_WIDTH + x) * 4, (y * CANVAS_WIDTH + x) * 4 + 3));
  const GREEN = [0, 177, 64];

  test('12. short straight baseline sections stay visible at both edges', () => {
    const bars = timelineBars(visualA, 5.5, layout); // full screen of loud speech
    expect(g.x0).toBeGreaterThan(40);
    expect(CANVAS_WIDTH - g.x1).toBeGreaterThan(40);
    // Bars fade into the baseline at both ends of the moving section.
    expect(bars[0].value).toBeLessThan(0.05);
    expect(bars[bars.length - 1].value).toBeLessThan(0.15);
    expect(Math.max(...bars.map((b) => b.value))).toBeGreaterThan(0.5);
    const data = render({ ...scene, vignette: 0 }, 5.5);
    const y = Math.round(g.y);
    for (const x of [2, Math.floor(g.x0) - 10, Math.ceil(g.x1) + 10, CANVAS_WIDTH - 3]) {
      expect(px(data, x, y)).toEqual([255, 255, 255]); // the line itself
      expect(px(data, x, y - 20)).toEqual(GREEN); // nothing above it
      expect(px(data, x, y + 20)).toEqual(GREEN); // nothing below it
    }
    // Inside, peaks are mirrored above and below the baseline.
    const mid = bars.reduce((best, b) => (b.value > best.value ? b : best));
    const h = Math.floor(mid.value * g.amplitude) - 3;
    expect(px(data, Math.round(mid.x), y - h)).toEqual([255, 255, 255]);
    expect(px(data, Math.round(mid.x), y + h)).toEqual([255, 255, 255]);
  });

  test('13. the baseline stays one third of the screen above the bottom', () => {
    expect(g.y).toBeCloseTo(CANVAS_HEIGHT - CANVAS_HEIGHT / 3, 6);
    expect(Math.round(g.y)).toBe(1280);
    const data = render({ ...scene, vignette: 0 }, 1.5);
    expect(px(data, 5, 1280)).toEqual([255, 255, 255]);
  });

  test('14. the trademark stays small, inset, and clear of the waveform', () => {
    const lowest = (height: number): number => g.y + CANVAS_HEIGHT * height + scene.waveform.thickness;
    for (const [w, h] of [[400, 200], [1000, 1000], [200, 2000], [3000, 100]]) {
      const r = trademarkRect(w, h);
      expect(r.width).toBeLessThanOrEqual(CANVAS_WIDTH * 0.18 + 1e-6);
      expect(r.height).toBeLessThanOrEqual(CANVAS_HEIGHT * 0.1 + 1e-6);
      expect(CANVAS_WIDTH - (r.x + r.width)).toBeGreaterThanOrEqual(64 - 1e-6);
      expect(CANVAS_HEIGHT - (r.y + r.height)).toBeGreaterThanOrEqual(64 - 1e-6);
      expect(r.y).toBeGreaterThan(lowest(scene.waveform.height));
      expect(r.y).toBeGreaterThan(lowest(LIMITS.height[1])); // even at the largest swing
    }
  });

  test('the dark-green vignette rises from the bottom and fades out before the waveform', () => {
    const top = vignetteTop(scene);
    expect(top).toBeGreaterThan(g.y + g.amplitude + scene.waveform.thickness);
    const data = render(scene, 1.5);
    const bottom = px(data, 540, CANVAS_HEIGHT - 1);
    expect(bottom[1]).toBeLessThan(110); // clearly darker at the bottom edge (plain green is 177)…
    expect(bottom[1]).toBeGreaterThan(bottom[0] + 30); // …but still a shade of green, not grey
    expect(bottom[1]).toBeGreaterThan(bottom[2]);
    // Fades smoothly: brightness rises steadily from the bottom to the top of the vignette.
    const rows = [0, 0.25, 0.5, 0.75, 0.95].map((f) => px(data, 540, Math.round(CANVAS_HEIGHT - 1 - f * (CANVAS_HEIGHT - 1 - top)))[1]);
    for (let i = 1; i < rows.length; i++) expect(rows[i]).toBeGreaterThan(rows[i - 1]);
    expect(px(data, 540, Math.floor(top) - 1)).toEqual(GREEN); // untouched just above it
    expect(px(data, 540, Math.round(g.y - g.amplitude - 20))).toEqual(GREEN); // around the waveform
    expect(px(data, 540, 300)).toEqual(GREEN); // text-safe area untouched
  });

  test('vignette 0% gives a uniform chroma green for keying', () => {
    const data = render({ ...scene, vignette: 0 }, 0);
    for (const y of [CANVAS_HEIGHT - 1, CANVAS_HEIGHT - 300, 300]) expect(px(data, 540, y)).toEqual(GREEN);
  });
});
