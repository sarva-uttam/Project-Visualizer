// Frame drawing shared by the browser preview (HTML canvas) and the MP4
// export (@napi-rs/canvas). Both are Skia-backed Canvas 2D implementations.
import {
  BACKGROUND_COLORS,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  artworkRect,
  waveformGeometry,
  type SceneSettings,
} from './scene.ts';
import { sampleWaveform, type VisualData } from './visual.ts';

export const WAVEFORM_POINTS = 160;
const VIGNETTE_REACH = 0.62; // fraction of canvas height the vignette fades over
const VIGNETTE_STOPS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [0.25, 0.82],
  [0.5, 0.5],
  [0.75, 0.18],
  [1, 0],
];
const GLOW_FACTOR = 2.5;

export interface ImageLike {
  readonly width: number;
  readonly height: number;
}

/** The subset of CanvasRenderingContext2D used here. */
export interface DrawContext<TImage> {
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  shadowBlur: number;
  shadowColor: string;
  save(): void;
  restore(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: TImage, dx: number, dy: number, dw: number, dh: number): void;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
}

/** Background, artwork and vignette: everything that does not move. */
export function drawBase<TImage extends ImageLike>(
  ctx: DrawContext<TImage>,
  scene: SceneSettings,
  artwork: TImage | null,
): void {
  ctx.save();
  ctx.fillStyle = BACKGROUND_COLORS[scene.background];
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  if (artwork && artwork.width > 0 && artwork.height > 0) {
    const r = artworkRect(artwork.width, artwork.height, scene.framing);
    ctx.drawImage(artwork, r.x, r.y, r.width, r.height);
  }
  if (scene.vignette > 0) {
    const top = CANVAS_HEIGHT * (1 - VIGNETTE_REACH);
    const gradient = ctx.createLinearGradient(0, CANVAS_HEIGHT, 0, top);
    for (const [offset, alpha] of VIGNETTE_STOPS) {
      gradient.addColorStop(offset, `rgba(0,0,0,${(alpha * scene.vignette).toFixed(4)})`);
    }
    ctx.fillStyle = gradient;
    ctx.fillRect(0, top, CANVAS_WIDTH, CANVAS_HEIGHT - top);
  }
  ctx.restore();
}

export function drawWaveform<TImage>(ctx: DrawContext<TImage>, scene: SceneSettings, values: Float32Array): void {
  const g = waveformGeometry(scene.waveform);
  const style = scene.waveform;
  ctx.save();
  ctx.strokeStyle = style.color;
  ctx.lineWidth = style.thickness;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = style.color;
  ctx.shadowBlur = style.thickness * GLOW_FACTOR;
  ctx.beginPath();
  const step = (g.x1 - g.x0) / (values.length - 1);
  for (let i = 0; i < values.length; i++) {
    const x = g.x0 + i * step;
    const y = g.y - values[i] * g.amplitude;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
}

/** Draws the complete frame for time t on top of a pre-rendered base layer. */
export function composeFrame<TImage>(
  ctx: DrawContext<TImage>,
  base: TImage,
  scene: SceneSettings,
  visual: VisualData | null,
  t: number,
): void {
  ctx.drawImage(base, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  const values = visual ? sampleWaveform(visual, t, WAVEFORM_POINTS) : new Float32Array(WAVEFORM_POINTS);
  drawWaveform(ctx, scene, values);
}
