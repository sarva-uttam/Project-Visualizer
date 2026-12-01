// Registers the bundled overlay font with Skia (@napi-rs/canvas) so the MP4
// export draws the text overlay with the same font as the browser preview.
import { GlobalFonts } from '@napi-rs/canvas';
import { fileURLToPath } from 'node:url';
import { OVERLAY_FONT_FAMILY } from '../src/shared/overlay.ts';

const FONT_FILE = fileURLToPath(new URL('../src/assets/fonts/DejaVuSans-Bold.ttf', import.meta.url));

let registered = false;

export function registerOverlayFont(): void {
  if (registered) return;
  if (!GlobalFonts.registerFromPath(FONT_FILE, OVERLAY_FONT_FAMILY)) {
    throw new Error(`Could not load the overlay font from ${FONT_FILE}.`);
  }
  registered = true;
}
