// The audio editing timeline: the edited recording as a row of clips.
// - top ruler, or a click anywhere: move the playhead
// - drag across the waveform: select a time range
// - double-click: select the whole clip
// - drag a clip's end: trim it (or pull trimmed audio back)
import { editedLength, placeClips, trimLimits, type ClipEdge, type PlacedClip } from '../shared/edits.ts';
import { clamp } from '../shared/math.ts';
import { PEAK_SAMPLES } from '../shared/peaks.ts';
import { heardRate, type Store } from './state.ts';

const RULER_PX = 20;
const EDGE_GRAB_PX = 7;
const DRAG_THRESHOLD_PX = 4;
const SNAP_PX = 6;
const SCRUB_MS = 120;
const MIN_VIEW_SECONDS = 1;
const COLORS = {
  background: '#101216', ruler: '#9AA0A6', clip: '#20242C', clipEdge: '#59616F', wave: '#C9CED6', handle: '#F5A524',
  selection: 'rgba(245,165,36,0.28)', selectionEdge: '#F5A524', removed: 'rgba(255,107,107,0.5)', restored: 'rgba(124,255,178,0.4)', playhead: '#FF5A5A',
} as const;

type Drag =
  | { readonly kind: 'scrub'; readonly soughtAt: number }
  | { readonly kind: 'select'; readonly x: number; readonly from: number; readonly moved: boolean }
  | { readonly kind: 'trim'; readonly clip: PlacedClip; readonly edge: ClipEdge; readonly x: number; readonly position: number };

export interface TimelineHooks {
  playhead(): number;
  playing(): boolean;
  seek(samples: number): void;
  /** Applies a finished trim. */
  trim(id: string, edge: ClipEdge, sourcePosition: number): void;
  /** The visible part changed (for the scroll bar): 0..1 position, and whether there is anything to scroll. */
  viewChanged(scroll: number, scrollable: boolean): void;
}

export class Timeline {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly still = document.createElement('canvas');
  private readonly store: Store;
  private readonly hooks: TimelineHooks;
  private peaks: Uint8Array = new Uint8Array(0);
  private peaksVersion = 0;
  private zoom = 0; // 0 = everything, 1 = one second across
  private viewStart = 0; // samples
  private drag: Drag | null = null;
  private stillKey = '';

  constructor(canvas: HTMLCanvasElement, store: Store, hooks: TimelineHooks) {
    this.canvas = canvas;
    this.store = store;
    this.hooks = hooks;
    store.subscribe((s, previous) => {
      if (s.edits !== previous.edits) this.drag = null; // e.g. undo during a drag
    });
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available.');
    this.ctx = ctx;
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    canvas.addEventListener('pointercancel', () => (this.drag = null));
    canvas.addEventListener('dblclick', (e) => this.selectClip(e));
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  setPeaks(peaks: Uint8Array): void {
    this.peaks = peaks;
    this.peaksVersion++;
    this.viewStart = 0;
  }

  /** 0 shows everything, 1 shows one second. Keeps the playhead in place. */
  setZoom(zoom: number): void {
    const x = clamp((this.hooks.playhead() - this.viewStart) / this.span, 0, 1);
    this.zoom = clamp(zoom, 0, 1);
    this.setView(this.hooks.playhead() - x * this.span);
  }

  setScroll(fraction: number): void {
    this.setView((this.length - this.span) * fraction);
  }

  private setView(start: number): void {
    const room = Math.max(0, this.length - this.span);
    this.viewStart = clamp(start, 0, room);
    this.hooks.viewChanged(room > 0 ? this.viewStart / room : 0, room > 1);
  }

  private get rate(): number {
    return this.store.state.project?.sampleRate ?? 48000;
  }

  private get length(): number {
    return Math.max(1, editedLength(this.store.state.edits.present));
  }

  /** Visible samples. */
  private get span(): number {
    const closest = Math.min(this.length, MIN_VIEW_SECONDS * this.rate);
    return this.length * (closest / this.length) ** this.zoom;
  }

  private resize(): void {
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = this.still.width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    this.canvas.height = this.still.height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    this.stillKey = '';
  }

  private toSample(clientX: number): number {
    const rect = this.canvas.getBoundingClientRect();
    return clamp(Math.round(this.viewStart + ((clientX - rect.left) / rect.width) * this.span), 0, this.length);
  }

  /** Selections stick to nearby clip ends, so cutting "to the end" leaves no sliver. */
  private snap(sample: number): number {
    const reach = (SNAP_PX / this.canvas.clientWidth) * this.span;
    const ends = [...placeClips(this.store.state.edits.present).map((c) => c.at), this.length];
    return ends.find((end) => Math.abs(end - sample) <= reach) ?? sample;
  }

  private toX(sample: number): number {
    return ((sample - this.viewStart) / this.span) * this.canvas.clientWidth;
  }

  /** The clip end under the pointer. At a join, the side the pointer is on decides which clip is meant. */
  private edgeAt(e: PointerEvent): { clip: PlacedClip; edge: ClipEdge } | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (e.clientY - rect.top < RULER_PX) return null;
    for (const clip of placeClips(this.store.state.edits.present)) {
      const left = x - this.toX(clip.at);
      const right = this.toX(clip.at + clip.end - clip.start) - x;
      const reach = Math.min(EDGE_GRAB_PX, (left + right) / 3);
      if (left >= 0 && left <= reach) return { clip, edge: 'start' };
      if (right >= 0 && right <= reach) return { clip, edge: 'end' };
    }
    return null;
  }

  private onDown(e: PointerEvent): void {
    if (!this.store.state.project || e.button !== 0) return;
    this.canvas.setPointerCapture(e.pointerId);
    const grabbed = this.edgeAt(e);
    if (grabbed) {
      this.drag = { kind: 'trim', ...grabbed, x: e.clientX, position: grabbed.clip[grabbed.edge] };
    } else if (e.clientY - this.canvas.getBoundingClientRect().top < RULER_PX) {
      this.drag = { kind: 'scrub', soughtAt: e.timeStamp };
      this.hooks.seek(this.toSample(e.clientX));
    } else {
      this.drag = { kind: 'select', x: e.clientX, from: this.toSample(e.clientX), moved: false };
    }
  }

  private onMove(e: PointerEvent): void {
    const { drag } = this;
    if (!drag) {
      this.canvas.style.cursor = this.edgeAt(e) ? 'ew-resize' : 'text';
    } else if (drag.kind === 'scrub') {
      if (this.hooks.playing() && e.timeStamp - drag.soughtAt < SCRUB_MS) return; // each jump restarts the sound
      this.drag = { ...drag, soughtAt: e.timeStamp };
      this.hooks.seek(this.toSample(e.clientX));
    } else if (drag.kind === 'select') {
      const moved = drag.moved || Math.abs(e.clientX - drag.x) > DRAG_THRESHOLD_PX;
      this.drag = { ...drag, moved };
      const [from, to] = [this.snap(drag.from), this.snap(this.toSample(e.clientX))];
      if (moved) this.store.update({ selection: to === from ? null : { start: Math.min(from, to), end: Math.max(from, to) } });
    } else {
      const { edits, project } = this.store.state;
      const limits = trimLimits(edits.present, drag.clip.id, drag.edge, Math.round((project?.duration ?? 0) * this.rate));
      const delta = ((e.clientX - drag.x) / this.canvas.clientWidth) * this.span;
      this.drag = { ...drag, position: clamp(Math.round(drag.clip[drag.edge] + delta), ...limits) };
    }
  }

  private onUp(e: PointerEvent): void {
    const { drag } = this;
    this.drag = null;
    if (drag?.kind === 'scrub') this.hooks.seek(this.toSample(e.clientX));
    else if (drag?.kind === 'trim') this.hooks.trim(drag.clip.id, drag.edge, drag.position);
    else if (drag?.kind === 'select' && !drag.moved) {
      this.store.update({ selection: null });
      this.hooks.seek(this.toSample(e.clientX));
    }
  }

  private selectClip(e: MouseEvent): void {
    const at = this.toSample(e.clientX);
    const clip = placeClips(this.store.state.edits.present).find((c) => at >= c.at && at < c.at + c.end - c.start);
    if (clip) this.store.update({ selection: { start: clip.at, end: clip.at + clip.end - clip.start } });
  }

  /** Called every animation frame; clips and waveform are only redrawn when they change. */
  draw(): void {
    const { ctx, canvas, store } = this;
    if (!store.state.project) return;
    const playhead = this.hooks.playhead();
    if (this.hooks.playing() && !this.drag && (playhead > this.viewStart + this.span || playhead < this.viewStart)) this.setView(playhead);
    if (this.viewStart > Math.max(0, this.length - this.span)) this.setView(this.viewStart);
    const key = JSON.stringify([store.state.edits.present, store.state.selection, store.state.speed.rate, this.viewStart, this.zoom, this.peaksVersion, this.drag]);
    if (key !== this.stillKey) {
      this.stillKey = key;
      this.drawStill();
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.still, 0, 0);
    const ratio = window.devicePixelRatio || 1;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = COLORS.playhead;
    ctx.fillRect(clamp(this.toX(playhead), 1, canvas.clientWidth - 1) - 1, 0, 2, canvas.clientHeight);
  }

  private drawStill(): void {
    const ctx = this.still.getContext('2d')!;
    const ratio = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(0, 0, w, h);
    const { selection, edits } = this.store.state;
    for (const clip of placeClips(edits.present)) this.drawClip(ctx, clip, w, h);
    if (selection) {
      const x0 = this.toX(selection.start);
      const x1 = this.toX(selection.end);
      ctx.fillStyle = COLORS.selection;
      ctx.fillRect(x0, RULER_PX, x1 - x0, h - RULER_PX);
      ctx.fillStyle = COLORS.selectionEdge;
      ctx.fillRect(x0, RULER_PX, 1, h - RULER_PX);
      ctx.fillRect(x1 - 1, RULER_PX, 1, h - RULER_PX);
    }
    if (this.drag?.kind === 'trim') this.drawTrim(ctx, this.drag, w, h);
    this.drawRuler(ctx);
  }

  private drawClip(ctx: CanvasRenderingContext2D, clip: PlacedClip, w: number, h: number): void {
    const x0 = this.toX(clip.at);
    const x1 = this.toX(clip.at + clip.end - clip.start);
    if (x1 < 0 || x0 > w) return;
    const inset = Math.min(1, (x1 - x0) / 4);
    ctx.fillStyle = COLORS.clip;
    ctx.beginPath();
    ctx.roundRect(x0 + inset, RULER_PX, Math.max(1, x1 - x0 - 2 * inset), h - RULER_PX, 5);
    ctx.fill();
    ctx.strokeStyle = COLORS.clipEdge;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = COLORS.wave;
    this.drawPeaks(ctx, Math.max(0, x0 + inset), Math.min(w, x1 - inset), (x) => clip.start + this.viewStart + (x / w) * this.span - clip.at, h);
    if (x1 - x0 < 24) return;
    ctx.fillStyle = COLORS.handle;
    const top = RULER_PX + (h - RULER_PX) / 2 - 13;
    ctx.fillRect(x0 + 3, top, 3, 26);
    ctx.fillRect(x1 - 6, top, 3, 26);
  }

  private drawPeaks(ctx: CanvasRenderingContext2D, from: number, to: number, sourceAt: (x: number) => number, h: number): void {
    const mid = RULER_PX + (h - RULER_PX) / 2;
    for (let x = Math.ceil(from); x < to; x++) {
      const a = Math.max(0, Math.floor(sourceAt(x) / PEAK_SAMPLES));
      const b = Math.max(a + 1, Math.floor(sourceAt(x + 1) / PEAK_SAMPLES));
      let peak = 0;
      for (let i = a; i < b && i < this.peaks.length; i++) peak = Math.max(peak, this.peaks[i]);
      // Square root makes quiet speech visible at this height.
      const size = Math.sqrt(peak / 255) * (h - RULER_PX - 12);
      ctx.fillRect(x, mid - size / 2, 1, Math.max(1, size));
    }
  }

  /** While trimming, nothing moves yet: red marks what goes away, green what comes back. */
  private drawTrim(ctx: CanvasRenderingContext2D, drag: Extract<Drag, { kind: 'trim' }>, w: number, h: number): void {
    const { clip, edge, position } = drag;
    const delta = position - clip[edge];
    const base = edge === 'start' ? clip.at : clip.at + clip.end - clip.start;
    const [x0, x1] = [this.toX(base), this.toX(base + delta)].sort((a, b) => a - b);
    const removing = edge === 'start' ? delta > 0 : delta < 0;
    if (!removing && delta !== 0) {
      ctx.fillStyle = COLORS.background;
      ctx.fillRect(x0, RULER_PX, x1 - x0, h - RULER_PX);
      ctx.fillStyle = COLORS.wave;
      this.drawPeaks(ctx, Math.max(0, x0), Math.min(w, x1), (x) => clip[edge] + this.viewStart + (x / w) * this.span - base, h);
    }
    ctx.fillStyle = removing ? COLORS.removed : COLORS.restored;
    ctx.fillRect(x0, RULER_PX, x1 - x0, h - RULER_PX);
    const label = `${removing ? '−' : '+'}${(Math.abs(delta) / heardRate(this.store.state)).toFixed(2)} s`;
    ctx.font = '600 12px system-ui, sans-serif';
    const width = ctx.measureText(label).width;
    const x = clamp((x0 + x1) / 2 - width / 2, 4, w - width - 4);
    ctx.fillStyle = COLORS.background;
    ctx.fillRect(x - 4, RULER_PX + 4, width + 8, 18);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(label, x, RULER_PX + 17);
  }

  private drawRuler(ctx: CanvasRenderingContext2D): void {
    const w = this.canvas.clientWidth;
    const rate = heardRate(this.store.state); // the ruler shows times in the finished video
    const from = this.viewStart / rate;
    const seconds = this.span / rate;
    const step = niceStep((seconds * 90) / w);
    ctx.fillStyle = COLORS.ruler;
    ctx.font = '11px system-ui, sans-serif';
    for (let n = Math.ceil(from / step); n * step <= from + seconds; n++) {
      const t = n * step;
      const x = this.toX(t * rate);
      ctx.fillRect(x, 0, 1, 6);
      const minutes = Math.floor(t / 60);
      ctx.fillText(`${minutes}:${(t - minutes * 60).toFixed(step < 1 ? 1 : 0).padStart(step < 1 ? 4 : 2, '0')}`, x + 4, 13);
    }
  }
}

function niceStep(raw: number): number {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  return steps.find((s) => s >= raw) ?? 600;
}
