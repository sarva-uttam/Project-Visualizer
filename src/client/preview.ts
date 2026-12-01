// Live 9:16 preview. Uses the same drawBase/composeFrame code as the export,
// at the same 1080x1920 resolution, driven by the audio element's clock. The
// waveform follows whichever track is audible (Original or Processed).
import { CANVAS_HEIGHT, CANVAS_WIDTH, artworkRect, type SceneSettings } from '../shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../shared/draw.ts';
import type { VisualData } from '../shared/visual.ts';
import { loadOverlayFont } from './overlay-font.ts';

export interface PreviewSource {
  scene(): SceneSettings;
  time(): number;
  /** Waveform data of the track that is audible right now. */
  visual(): VisualData | null;
  /** Changes whenever visual() would return different data (track switch or new render). */
  visualKey(): string;
}

export type PreviewImage = 'artwork' | 'trademark';

export class Preview {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly base = document.createElement('canvas');
  private readonly images: Record<PreviewImage, HTMLImageElement | null> = { artwork: null, trademark: null };
  private fontReady = false;
  private fontError: string | null = null;
  private baseKey = '';
  private lastFrameKey = '';
  private readonly canvas: HTMLCanvasElement;
  private readonly source: PreviewSource;
  private readonly onPan: (offsetX: number, offsetY: number) => void;

  constructor(canvas: HTMLCanvasElement, source: PreviewSource, onPan: (offsetX: number, offsetY: number) => void) {
    this.canvas = canvas;
    this.source = source;
    this.onPan = onPan;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available in this browser.');
    this.ctx = ctx;
    this.base.width = CANVAS_WIDTH;
    this.base.height = CANVAS_HEIGHT;
    this.installPanning();
    loadOverlayFont()
      .then(() => {
        this.fontReady = true;
        this.baseKey = '';
      })
      .catch((err: unknown) => {
        this.fontError = err instanceof Error ? err.message : String(err);
      });
    const loop = (): void => {
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  async setImage(kind: PreviewImage, url: string | null): Promise<void> {
    if (!url) {
      this.images[kind] = null;
    } else {
      const img = new Image();
      img.src = url;
      await img.decode();
      this.images[kind] = img;
    }
    this.baseKey = '';
  }

  private get artwork(): HTMLImageElement | null {
    return this.images.artwork;
  }

  /** Why the text overlay cannot be drawn, if the font failed to load. */
  get overlayProblem(): string | null {
    return this.fontError;
  }

  private draw(): void {
    const scene = this.source.scene();
    // Text waits for the bundled font, so preview and export always use the same one.
    const text = this.fontReady ? scene.text : '';
    const baseKey = JSON.stringify([scene.background, scene.vignette, scene.framing, scene.waveform, scene.trademarkOpacity, text, this.artwork?.src ?? '', this.images.trademark?.src ?? '']);
    if (baseKey !== this.baseKey) {
      const baseCtx = this.base.getContext('2d') as unknown as DrawContext<HTMLImageElement>;
      drawBase(baseCtx, { ...scene, text }, this.artwork, this.images.trademark);
      this.baseKey = baseKey;
    }
    const t = this.source.time();
    const visual = this.source.visual();
    const frameKey = `${baseKey}|${JSON.stringify(scene.waveform)}|${t}|${this.source.visualKey()}`;
    if (frameKey === this.lastFrameKey) return;
    this.lastFrameKey = frameKey;
    composeFrame(this.ctx as unknown as DrawContext<HTMLCanvasElement>, this.base, scene, visual, t);
  }

  /** Forces a redraw (e.g. after new waveform data arrives). */
  invalidate(): void {
    this.lastFrameKey = '';
  }

  private installPanning(): void {
    let start: { x: number; y: number; ox: number; oy: number } | null = null;
    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.artwork) return;
      const f = this.source.scene().framing;
      start = { x: e.clientX, y: e.clientY, ox: f.offsetX, oy: f.offsetY };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      if (!start || !this.artwork) return;
      const scene = this.source.scene();
      const r = artworkRect(this.artwork.naturalWidth, this.artwork.naturalHeight, scene.framing);
      const pxPerCss = CANVAS_WIDTH / this.canvas.getBoundingClientRect().width;
      const panX = (r.width - CANVAS_WIDTH) / 2;
      const panY = (r.height - CANVAS_HEIGHT) / 2;
      const dx = (e.clientX - start.x) * pxPerCss;
      const dy = (e.clientY - start.y) * pxPerCss;
      // Dragging right moves the image right, i.e. shows more of its left side.
      const ox = panX > 0 ? start.ox - dx / panX : 0;
      const oy = panY > 0 ? start.oy - dy / panY : 0;
      this.onPan(Math.max(-1, Math.min(1, ox)), Math.max(-1, Math.min(1, oy)));
    });
    const end = (): void => {
      start = null;
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
  }
}
