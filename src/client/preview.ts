// Live 9:16 preview. Uses the same drawBase/composeFrame code as the export,
// at the same 1080x1920 resolution, driven by the audio clock. The waves
// follow the audio that is heard: the edit at its speed, with or without the
// radio effect. A background video shows the frame the export has at that time.
import { CANVAS_HEIGHT, CANVAS_WIDTH, artworkRect, frameNumber, type SceneSettings } from '../shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../shared/draw.ts';
import type { VisualData } from '../shared/visual.ts';
import type { VideoSample } from './engine/background-video.ts';
import { loadOverlayFont } from './overlay-font.ts';
import type { VideoPlayback } from './video-playback.ts';

export interface PreviewSource {
  scene(): SceneSettings;
  /** Seconds on the finished video. */
  time(): number;
  /** Wave data of the audio that is heard right now. */
  visual(): VisualData | null;
}

export type PreviewImage = 'artwork' | 'trademark';

interface DrawnFrame {
  readonly base: string;
  readonly t: number;
  readonly visual: VisualData | null;
  readonly picture: VideoSample | null;
}

export class Preview {
  private readonly ctx: CanvasRenderingContext2D;
  private readonly base = document.createElement('canvas');
  private readonly images: Record<PreviewImage, HTMLImageElement | null> = { artwork: null, trademark: null };
  /** Shown instead of the artwork image. */
  private video: VideoPlayback<VideoSample> | null = null;
  private fontReady = false;
  private baseKey = '';
  private lastFrame: DrawnFrame | null = null;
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
        console.error('The title font could not be loaded.', err);
      });
    const loop = (): void => {
      this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  async setImage(kind: PreviewImage, url: string | null): Promise<void> {
    const image = url ? new Image() : null;
    if (image && url) {
      image.src = url;
      await image.decode();
    }
    this.images[kind] = image;
    if (kind === 'artwork') this.replaceVideo(null);
    this.baseKey = '';
  }

  setVideo(video: VideoPlayback<VideoSample>): void {
    this.images.artwork = null;
    this.replaceVideo(video);
    this.baseKey = '';
  }

  /** Number of the background-video frame on screen, -1 = none (for tests). */
  get videoFrame(): number {
    return this.video?.shownFrame ?? -1;
  }

  private replaceVideo(video: VideoPlayback<VideoSample> | null): void {
    this.video?.close();
    this.video = video;
    this.lastFrame = null;
  }

  /** Size of the background photo or video, if it is being shown. */
  private get mediaSize(): { readonly width: number; readonly height: number } | null {
    if (this.source.scene().background !== 'artwork') return null;
    return this.video?.details ?? this.images.artwork;
  }

  private draw(): void {
    const scene = this.source.scene();
    const video = scene.background === 'artwork' ? this.video : null;
    const { artwork, trademark } = this.images;
    // Text waits for the bundled font, so preview and export always use the same one.
    const text = this.fontReady ? scene.text : '';
    const baseKey = JSON.stringify([scene.background, scene.vignette, scene.framing, scene.waveform, scene.trademarkOpacity, text, artwork?.src ?? '', trademark?.src ?? '', video !== null]);
    if (baseKey !== this.baseKey) {
      const baseCtx = this.base.getContext('2d') as unknown as DrawContext<HTMLImageElement>;
      drawBase(baseCtx, { ...scene, text }, artwork, trademark, video !== null);
      this.baseKey = baseKey;
    }
    const t = this.source.time();
    const visual = this.source.visual();
    const picture = video?.at(frameNumber(t)) ?? null;
    const last = this.lastFrame;
    if (last && last.base === baseKey && last.t === t && last.visual === visual && last.picture === picture) return;
    this.lastFrame = { base: baseKey, t, visual, picture };
    composeFrame(this.ctx as unknown as DrawContext<HTMLCanvasElement>, this.base, scene, visual, t, video && (() => this.drawPicture(picture, scene)));
  }

  private drawPicture(picture: VideoSample | null, scene: SceneSettings): void {
    const size = this.mediaSize;
    if (!picture || !size) return;
    const r = artworkRect(size.width, size.height, scene.framing);
    picture.draw(this.ctx, r.x, r.y, r.width, r.height);
  }

  private installPanning(): void {
    let start: { x: number; y: number; ox: number; oy: number } | null = null;
    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.mediaSize) return;
      const f = this.source.scene().framing;
      start = { x: e.clientX, y: e.clientY, ox: f.offsetX, oy: f.offsetY };
      this.canvas.setPointerCapture(e.pointerId);
    });
    this.canvas.addEventListener('pointermove', (e) => {
      const size = this.mediaSize;
      if (!start || !size) return;
      const r = artworkRect(size.width, size.height, this.source.scene().framing);
      const pxPerCss = CANVAS_WIDTH / this.canvas.getBoundingClientRect().width;
      const panX = (r.width - CANVAS_WIDTH) / 2;
      const panY = (r.height - CANVAS_HEIGHT) / 2;
      const dx = (e.clientX - start.x) * pxPerCss;
      const dy = (e.clientY - start.y) * pxPerCss;
      // Dragging right moves the picture right, i.e. shows more of its left side.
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
