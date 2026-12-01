// Loads the bundled overlay font (DejaVu Sans Bold) into the page or a worker,
// so the preview and the in-browser export draw text with the same font as
// the local server export. Vite turns the import into a hashed asset URL that
// works under the GitHub Pages base path too.
import fontUrl from '../assets/fonts/DejaVuSans-Bold.ttf?url';
import { OVERLAY_FONT_FAMILY } from '../shared/overlay.ts';

let loading: Promise<void> | null = null;

/** Resolves once the font can be used by canvases in this page or worker. */
export function loadOverlayFont(): Promise<void> {
  loading ??= (async () => {
    const face = new FontFace(OVERLAY_FONT_FAMILY, `url(${fontUrl})`);
    await face.load();
    const scope = globalThis as unknown as { document?: Document; fonts?: FontFaceSet };
    const fonts = scope.document?.fonts ?? scope.fonts;
    if (!fonts) throw new Error('This browser cannot load fonts for the text overlay.');
    fonts.add(face);
  })();
  return loading;
}
