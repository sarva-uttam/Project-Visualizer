// Portrait canvas settings and layout math, shared by the browser preview and
// the server-side MP4 export so both produce the same composition.
import { clamp } from './segments.ts';
import type { TimelineLayout } from './visual.ts';

export const CANVAS_WIDTH = 1080;
export const CANVAS_HEIGHT = 1920;
export const FPS = 30;

export type BackgroundPreset = 'black' | 'green';
export const BACKGROUND_COLORS: Readonly<Record<BackgroundPreset, string>> = {
  black: '#000000',
  green: '#00B140', // chroma-key green
};

export interface ArtworkFraming {
  /** 1 = image just covers the canvas; up to 4x. */
  readonly zoom: number;
  /** -1..1 across the available pan range (image always covers the canvas). */
  readonly offsetX: number;
  readonly offsetY: number;
}

export interface WaveformStyle {
  /** Width of the moving timeline as a fraction of canvas width, centred; the baseline always spans the full width. */
  readonly widthFraction: number;
  /** Fraction of canvas height, measured up from the bottom edge. */
  readonly positionFromBottom: number;
  readonly color: string;
  /** Line thickness in output pixels. */
  readonly thickness: number;
  /** Peak swing as a fraction of canvas height. */
  readonly height: number;
}

export interface SceneSettings {
  readonly background: BackgroundPreset;
  /** 0..1 strength of the bottom vignette. */
  readonly vignette: number;
  readonly framing: ArtworkFraming;
  readonly waveform: WaveformStyle;
  /** Text drawn at the top left of the canvas; '' draws nothing. Line breaks are kept. */
  readonly text: string;
  /** 0..1 opacity of the bottom-right trademark image (its own transparency is kept). */
  readonly trademarkOpacity: number;
}

export const DEFAULT_SCENE: SceneSettings = {
  background: 'black',
  vignette: 0.85,
  framing: { zoom: 1, offsetX: 0, offsetY: 0 },
  waveform: { widthFraction: 0.9, positionFromBottom: 1 / 3, color: '#FFFFFF', thickness: 4, height: 0.05 },
  text: '',
  trademarkOpacity: 0.85,
};

export const MAX_OVERLAY_TEXT_CHARS = 300;
/** Scroll speed of the timeline: output pixels per second of audio (6 px per bar at 40 bars/s). */
export const TIMELINE_PX_PER_SECOND = 240;
/** Share of the moving section over which old bars fade out (left) and new bars fade in (right). */
export const TIMELINE_FADE_LEFT = 0.12;
export const TIMELINE_FADE_RIGHT = 0.015;
/** The old default width (one third), migrated to the timeline's default. */
const LEGACY_DEFAULT_WIDTH = 1 / 3;

export const LIMITS = {
  zoom: [1, 4],
  offset: [-1, 1],
  vignette: [0, 1],
  widthFraction: [0.3, 0.96],
  positionFromBottom: [0.05, 0.95],
  thickness: [1, 16],
  height: [0.01, 0.15],
  trademarkOpacity: [0, 1],
} as const;

const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where to draw the artwork so it covers the canvas, honouring zoom and pan. */
export function artworkRect(imageWidth: number, imageHeight: number, framing: ArtworkFraming, w = CANVAS_WIDTH, h = CANVAS_HEIGHT): Rect {
  const scale = Math.max(w / imageWidth, h / imageHeight) * clamp(framing.zoom, ...LIMITS.zoom);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  const panX = (width - w) / 2;
  const panY = (height - h) / 2;
  return {
    x: (w - width) / 2 - clamp(framing.offsetX, -1, 1) * panX,
    y: (h - height) / 2 - clamp(framing.offsetY, -1, 1) * panY,
    width,
    height,
  };
}

export interface WaveformGeometry {
  readonly x0: number;
  readonly x1: number;
  readonly y: number;
  readonly amplitude: number;
}

/** Where the scrolling timeline sits and how fast it moves. */
export function timelineLayout(style: WaveformStyle, w = CANVAS_WIDTH): TimelineLayout {
  const g = waveformGeometry(style, w);
  return { x0: g.x0, x1: g.x1, pxPerSecond: TIMELINE_PX_PER_SECOND, fadeLeft: TIMELINE_FADE_LEFT, fadeRight: TIMELINE_FADE_RIGHT };
}

/** Normalises line endings, removes control characters (except line breaks) and caps the length. */
export function sanitizeOverlayText(input: unknown): string {
  if (typeof input !== 'string') return '';
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .slice(0, MAX_OVERLAY_TEXT_CHARS);
}

export function waveformGeometry(style: WaveformStyle, w = CANVAS_WIDTH, h = CANVAS_HEIGHT): WaveformGeometry {
  const width = w * style.widthFraction;
  const x0 = (w - width) / 2;
  return { x0, x1: x0 + width, y: h * (1 - style.positionFromBottom), amplitude: h * style.height };
}

function num(value: unknown, fallback: number, [lo, hi]: readonly [number, number]): number {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, lo, hi) : fallback;
}

/** Validates untrusted scene data, falling back to defaults for bad fields. */
export function parseScene(input: unknown): SceneSettings {
  const s = (input ?? {}) as Record<string, unknown>;
  const f = (s.framing ?? {}) as Record<string, unknown>;
  const w = (s.waveform ?? {}) as Record<string, unknown>;
  const d = DEFAULT_SCENE;
  return {
    background: s.background === 'green' ? 'green' : 'black',
    vignette: num(s.vignette, d.vignette, LIMITS.vignette),
    framing: {
      zoom: num(f.zoom, d.framing.zoom, LIMITS.zoom),
      offsetX: num(f.offsetX, 0, LIMITS.offset),
      offsetY: num(f.offsetY, 0, LIMITS.offset),
    },
    waveform: {
      widthFraction: Math.abs(Number(w.widthFraction) - LEGACY_DEFAULT_WIDTH) < 1e-6 ? d.waveform.widthFraction : num(w.widthFraction, d.waveform.widthFraction, LIMITS.widthFraction),
      positionFromBottom: num(w.positionFromBottom, d.waveform.positionFromBottom, LIMITS.positionFromBottom),
      color: typeof w.color === 'string' && COLOR_PATTERN.test(w.color) ? w.color : d.waveform.color,
      thickness: num(w.thickness, d.waveform.thickness, LIMITS.thickness),
      height: num(w.height, d.waveform.height, LIMITS.height),
    },
    text: sanitizeOverlayText(s.text),
    trademarkOpacity: num(s.trademarkOpacity, d.trademarkOpacity, LIMITS.trademarkOpacity),
  };
}
