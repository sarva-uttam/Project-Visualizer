// Frame drawing shared by the browser preview (HTML canvas) and the MP4
// export (@napi-rs/canvas). Both are Skia-backed Canvas 2D implementations.
import {
  BACKGROUND_COLORS,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  artworkRect,
  TIMELINE_PX_PER_SECOND,
  timelineLayout,
  waveformGeometry,
  type SceneSettings,
} from './scene.ts';
import { PEAK_RATE, timelineBars, type TimelineBar, type VisualData } from './visual.ts';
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
const VIGNETTE_RGB: Readonly<Record<SceneSettings['background'], string>> = { green: '0,40,14', black: '0,0,0' };
const GLOW_FACTOR = 2.5;
const TIMELINE_BAR_SPACING = TIMELINE_PX_PER_SECOND / PEAK_RATE;
/** Gap between neighbouring bars, in output pixels (bars sit 6 px apart). */
const BAR_GAP_PX = 2;
/** Bars shorter than this (half-height, px) are left out; the baseline already covers them. */
const MIN_BAR_PX = 0.5;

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
 * overlays (text top left, trademark bottom right) above them.
 */
export function drawBase<TImage extends ImageLike>(
  ctx: DrawContext<TImage>,
  scene: SceneSettings,
  artwork: TImage | null,
  trademark: TImage | null = null,
): void {
  ctx.save();
  ctx.fillStyle = BACKGROUND_COLORS[scene.background];
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  if (artwork && artwork.width > 0 && artwork.height > 0) {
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
 * The line across the whole canvas: a straight baseline from edge to edge,
 * plus thin vertical bars mirrored above and below it for the scrolling
 * timeline. Drawn as one stroke so colour, thickness and glow match.
 */
export function drawWaveform<TImage>(ctx: DrawContext<TImage>, scene: SceneSettings, bars: readonly TimelineBar[]): void {
  const g = waveformGeometry(scene.waveform);
  const style = scene.waveform;
  const spacing = TIMELINE_BAR_SPACING;
  ctx.save();
  ctx.strokeStyle = style.color;
  ctx.lineWidth = style.thickness;
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'miter';
  ctx.shadowColor = style.color;
  ctx.shadowBlur = style.thickness * GLOW_FACTOR;
  ctx.beginPath();
  ctx.moveTo(-style.thickness, g.y);
  ctx.lineTo(CANVAS_WIDTH + style.thickness, g.y);
  ctx.stroke();
  ctx.lineWidth = Math.max(1, Math.min(style.thickness, spacing - BAR_GAP_PX));
  ctx.beginPath();
  for (const bar of bars) {
    const h = bar.value * g.amplitude;
    if (h < MIN_BAR_PX) continue;
    ctx.moveTo(bar.x, g.y - h);
    ctx.lineTo(bar.x, g.y + h);
  }
  ctx.stroke();
  ctx.restore();
}

/** Timeline bars for time t (none without data). */
export function waveformBars(scene: SceneSettings, visual: VisualData | null, t: number): TimelineBar[] {
  return timelineBars(visual, t, timelineLayout(scene.waveform));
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
  drawWaveform(ctx, scene, waveformBars(scene, visual, t));
}
