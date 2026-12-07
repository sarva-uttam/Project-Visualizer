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
import type { VisualData } from './visual.ts';
import { POINT_STEP, WAVE_LAYERS, waveShape } from './waves.ts';
import { layoutOverlayText, overlayFont, trademarkRect } from './overlay.ts';

const TEXT_COLOR = '#FFFFFF';
const TEXT_SHADOW = 'rgba(0,0,0,0.65)';
const TEXT_SHADOW_BLUR = 14;
/** Gap kept between the lowest point the waveform can reach and the top of the vignette. */
const VIGNETTE_CLEARANCE_PX = 24;
/** Strongest opacity, at the bottom edge, at vignette strength 100%. */
const VIGNETTE_MAX_ALPHA = 0.9;
/**
 * Offset from the bottom edge (0) to the top of the vignette (1) → share of
 * the full opacity. A slow, smooth fall-off: dense at the bottom, gone at the top.
 */
const VIGNETTE_STOPS: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [0.25, 0.78],
  [0.5, 0.5],
  [0.75, 0.2],
  [0.9, 0.06],
  [1, 0],
];
/** Vignette colour per background: a dark shade of the chroma green, black otherwise. */
const VIGNETTE_RGB: Readonly<Record<SceneSettings['background'], string>> = { green: '0,40,14', black: '0,0,0', artwork: '0,0,0' };
const GLOW_FACTOR = 4;
/** Thickness of the outer layers compared with the main line. */
const OUTER_THICKNESS = 0.7;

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
  globalAlpha: number;
  font: string;
  textBaseline: string;
  save(): void;
  restore(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: TImage, dx: number, dy: number, dw: number, dh: number): void;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { readonly width: number };
}

/**
 * Everything that does not move: background, artwork, vignette, then the two
 * overlays (text top left, trademark bottom right) above them. `overVideo`
 * leaves the background transparent for a moving picture underneath.
 */
export function drawBase<TImage extends ImageLike>(
  ctx: DrawContext<TImage>,
  scene: SceneSettings,
  artwork: TImage | null,
  trademark: TImage | null = null,
  overVideo = false,
): void {
  ctx.save();
  if (overVideo) {
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  } else {
    ctx.fillStyle = BACKGROUND_COLORS[scene.background];
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  }
  if (!overVideo && scene.background === 'artwork' && artwork && artwork.width > 0 && artwork.height > 0) {
    const r = artworkRect(artwork.width, artwork.height, scene.framing);
    ctx.drawImage(artwork, r.x, r.y, r.width, r.height);
  }
  const top = vignetteTop(scene);
  if (scene.vignette > 0 && top < CANVAS_HEIGHT) {
    const gradient = ctx.createLinearGradient(0, CANVAS_HEIGHT, 0, top);
    for (const [offset, share] of VIGNETTE_STOPS) {
      gradient.addColorStop(offset, `rgba(${VIGNETTE_RGB[scene.background]},${(share * VIGNETTE_MAX_ALPHA * scene.vignette).toFixed(4)})`);
    }
    ctx.fillStyle = gradient;
    ctx.fillRect(0, top, CANVAS_WIDTH, CANVAS_HEIGHT - top);
  }
  ctx.restore();
  drawOverlayText(ctx, scene.text);
  if (trademark && trademark.width > 0 && trademark.height > 0 && scene.trademarkOpacity > 0) {
    const r = trademarkRect(trademark.width, trademark.height);
    ctx.save();
    ctx.globalAlpha = scene.trademarkOpacity; // multiplies the image's own alpha, so transparent areas stay transparent
    ctx.drawImage(trademark, r.x, r.y, r.width, r.height);
    ctx.restore();
  }
}

/** Top of the bottom vignette: just below the lowest point the waveform can reach, so it never darkens the line. */
export function vignetteTop(scene: SceneSettings): number {
  const g = waveformGeometry(scene.waveform);
  return Math.min(CANVAS_HEIGHT, g.y + g.amplitude + scene.waveform.thickness + VIGNETTE_CLEARANCE_PX);
}

export function drawOverlayText<TImage>(ctx: DrawContext<TImage>, text: string): void {
  const measure = (line: string, size: number): number => {
    ctx.font = overlayFont(size);
    return ctx.measureText(line).width;
  };
  ctx.save();
  const layout = layoutOverlayText(text, measure);
  if (layout) {
    ctx.font = overlayFont(layout.fontSize);
    ctx.textBaseline = 'top';
    ctx.fillStyle = TEXT_COLOR;
    ctx.shadowColor = TEXT_SHADOW;
    ctx.shadowBlur = TEXT_SHADOW_BLUR;
    layout.lines.forEach((line, i) => ctx.fillText(line, layout.x, layout.y + i * layout.lineHeight));
  }
  ctx.restore();
}

/**
 * The radio waves: layered curves over the active width, running into one
 * straight line from edge to edge of the canvas. In silence every layer lies
 * on that line.
 */
export function drawWaves<TImage>(ctx: DrawContext<TImage>, scene: SceneSettings, visual: VisualData | null, t: number): void {
  const g = waveformGeometry(scene.waveform);
  const { color, thickness } = scene.waveform;
  const points = Math.round((g.x1 - g.x0) / POINT_STEP);
  const curves = waveShape(visual, t, points);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';
  WAVE_LAYERS.forEach((layer, n) => {
    const main = layer.offset === 0;
    ctx.globalAlpha = layer.opacity;
    ctx.lineWidth = main ? thickness : Math.max(1, thickness * OUTER_THICKNESS);
    ctx.shadowColor = color;
    ctx.shadowBlur = main ? thickness * GLOW_FACTOR : 0;
    ctx.beginPath();
    ctx.moveTo(-thickness, g.y);
    for (let i = 0; i <= points; i++) ctx.lineTo(g.x0 + ((g.x1 - g.x0) * i) / points, g.y - curves[n][i] * g.amplitude);
    ctx.lineTo(CANVAS_WIDTH + thickness, g.y);
    ctx.stroke();
  });
  ctx.restore();
}

/**
 * Draws the complete frame for time t on top of a pre-rendered base layer.
 * With a background video, `drawVideo` paints its picture first and the base
 * layer (drawn with `overVideo`) goes over it.
 */
export function composeFrame<TImage>(
  ctx: DrawContext<TImage>,
  base: TImage,
  scene: SceneSettings,
  visual: VisualData | null,
  t: number,
  drawVideo: (() => void) | null = null,
): void {
  if (drawVideo) {
    ctx.fillStyle = BACKGROUND_COLORS[scene.background];
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    drawVideo();
  }
  ctx.drawImage(base, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  drawWaves(ctx, scene, visual, t);
}
