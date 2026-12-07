import { describe, expect, test } from 'vitest';
import { OVERLAY_INSET, layoutOverlayText, trademarkRect } from '../src/shared/overlay.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, MAX_OVERLAY_TEXT_CHARS, parseScene } from '../src/shared/scene.ts';

// Monospace stand-in: every character is 0.6 em wide.
const measure = (text: string, size: number): number => text.length * size * 0.6;

describe('text overlay layout', () => {
  test('empty or whitespace-only text draws nothing', () => {
    expect(layoutOverlayText('', measure)).toBeNull();
    expect(layoutOverlayText(' \n  ', measure)).toBeNull();
  });

  test('keeps line breaks and starts at the top-left inset', () => {
    const l = layoutOverlayText('One\nTwo\n\nFour', measure)!;
    expect(l.lines).toEqual(['One', 'Two', '', 'Four']);
    expect(l.x).toBe(OVERLAY_INSET);
    expect(l.y).toBe(OVERLAY_INSET);
  });

  test('wraps long lines and long words so every line fits inside the insets', () => {
    const l = layoutOverlayText(`${'word '.repeat(40)}${'x'.repeat(80)}`, measure)!;
    for (const line of l.lines) expect(measure(line, l.fontSize)).toBeLessThanOrEqual(CANVAS_WIDTH - 2 * OVERLAY_INSET);
    expect(l.lines.length).toBeGreaterThan(3);
  });

  test('very long text shrinks, then is cut with an ellipsis, and never leaves the canvas', () => {
    const l = layoutOverlayText('line\n'.repeat(200), measure)!;
    expect(l.y + l.lines.length * l.lineHeight).toBeLessThan(CANVAS_HEIGHT * 0.45);
    expect(l.lines[l.lines.length - 1].endsWith('…')).toBe(true);
  });

  test('parseScene keeps line breaks, strips control characters and caps the length', () => {
    expect(parseScene({ text: 'A\r\nB\u0007C' }).text).toBe('A\nBC');
    expect(parseScene({ text: 'x'.repeat(1000) }).text.length).toBe(MAX_OVERLAY_TEXT_CHARS);
    expect(parseScene({ text: 42 }).text).toBe('');
  });
});

describe('trademark placement', () => {
  test('small, proportional, bottom-right with an inset', () => {
    for (const [w, h] of [[400, 200], [200, 400], [3000, 3000], [50, 20]]) {
      const r = trademarkRect(w, h);
      expect(r.width / r.height).toBeCloseTo(w / h, 6);
      expect(r.x + r.width).toBeCloseTo(CANVAS_WIDTH - OVERLAY_INSET, 6);
      expect(r.y + r.height).toBeCloseTo(CANVAS_HEIGHT - OVERLAY_INSET, 6);
      expect(r.width).toBeLessThanOrEqual(CANVAS_WIDTH * 0.18 + 1e-6);
      expect(r.height).toBeLessThanOrEqual(CANVAS_HEIGHT * 0.1 + 1e-6);
    }
  });
});
