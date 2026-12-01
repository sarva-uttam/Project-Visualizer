// Layout for the two overlays drawn above the background and vignette:
// the text at the top left and the trademark image at the bottom right.
// Pure math shared by the browser preview and both MP4 exporters; text width
// comes from the caller's canvas (same bundled font everywhere).
import { CANVAS_HEIGHT, CANVAS_WIDTH, type Rect } from './scene.ts';

/** Family name the bundled DejaVu Sans Bold is registered under in every canvas. */
export const OVERLAY_FONT_FAMILY = 'CV Overlay';
/** Gap between an overlay and the canvas edges, in output pixels. */
export const OVERLAY_INSET = 64;
const TEXT_MAX_SIZE = 60;
const TEXT_MIN_SIZE = 30;
const TEXT_SIZE_STEP = 2;
const LINE_HEIGHT = 1.25;
/** The text block never grows taller than this fraction of the canvas. */
const TEXT_MAX_HEIGHT_FRACTION = 0.4;
/** The trademark fits inside a box of this size (fractions of the canvas). */
const TRADEMARK_MAX_WIDTH_FRACTION = 0.18;
const TRADEMARK_MAX_HEIGHT_FRACTION = 0.1;
const ELLIPSIS = '…';

export function overlayFont(size: number): string {
  return `${size}px "${OVERLAY_FONT_FAMILY}"`;
}

export interface TextLayout {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly x: number;
  /** Top of the first line (draw with textBaseline = 'top'). */
  readonly y: number;
  readonly lines: readonly string[];
}

/** Measures text width at a given font size. */
export type Measure = (text: string, fontSize: number) => number;

/** Breaks one paragraph into lines no wider than maxWidth; long words are split by character. */
function wrapParagraph(paragraph: string, maxWidth: number, size: number, measure: Measure): string[] {
  if (paragraph.trim() === '') return [''];
  const lines: string[] = [];
  let line = '';
  for (const word of paragraph.split(/ +/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (measure(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    let rest = word;
    while (measure(rest, size) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && measure(rest.slice(0, cut), size) > maxWidth) cut--;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  lines.push(line);
  return lines;
}

function wrapAll(text: string, maxWidth: number, size: number, measure: Measure): string[] {
  return text.split('\n').flatMap((p) => wrapParagraph(p, maxWidth, size, measure));
}

/**
 * Lays out the overlay text: honours line breaks, wraps to the canvas width
 * minus the insets, shrinks the font if needed, and as a last resort cuts the
 * text with an ellipsis so it always stays inside the canvas. Returns null
 * for empty text.
 */
export function layoutOverlayText(text: string, measure: Measure, w = CANVAS_WIDTH, h = CANVAS_HEIGHT): TextLayout | null {
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed.trim() === '') return null;
  const maxWidth = w - 2 * OVERLAY_INSET;
  const maxHeight = h * TEXT_MAX_HEIGHT_FRACTION;
  let size = TEXT_MAX_SIZE;
  let lines = wrapAll(trimmed, maxWidth, size, measure);
  while (size > TEXT_MIN_SIZE && lines.length * size * LINE_HEIGHT > maxHeight) {
    size -= TEXT_SIZE_STEP;
    lines = wrapAll(trimmed, maxWidth, size, measure);
  }
  const maxLines = Math.max(1, Math.floor(maxHeight / (size * LINE_HEIGHT)));
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last.length > 0 && measure(last + ELLIPSIS, size) > maxWidth) last = last.slice(0, -1);
    lines = [...kept.slice(0, -1), last.replace(/\s+$/, '') + ELLIPSIS];
  }
  return { fontSize: size, lineHeight: size * LINE_HEIGHT, x: OVERLAY_INSET, y: OVERLAY_INSET, lines };
}

/** Bottom-right box for the trademark: small, proportions preserved. */
export function trademarkRect(imageWidth: number, imageHeight: number, w = CANVAS_WIDTH, h = CANVAS_HEIGHT): Rect {
  const scale = Math.min((w * TRADEMARK_MAX_WIDTH_FRACTION) / imageWidth, (h * TRADEMARK_MAX_HEIGHT_FRACTION) / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return { x: w - OVERLAY_INSET - width, y: h - OVERLAY_INSET - height, width, height };
}
