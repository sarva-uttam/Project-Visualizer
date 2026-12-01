// Timeline: overview of the original recording with speaker turns.
// - click empty space: seek
// - drag on empty space: mark a new turn for the "Mark as" speaker
// - click a turn: select it (and seek)
// - drag a turn's edge: adjust its boundary
import { addSegment, setSegmentBounds, type Segment } from '../shared/segments.ts';
import { speakerColor, speakerName, type Store } from './state.ts';

const EDGE_GRAB_PX = 7;
const DRAG_THRESHOLD_PX = 4;
const PEAKS_PER_SECOND = 100;

type Drag =
  | { kind: 'create'; startX: number; startT: number; currentT: number; moved: boolean }
  | { kind: 'edge'; id: string; edge: 'start' | 'end' }
  | { kind: 'click'; startX: number; segmentId: string | null };

export class Timeline {
  private readonly ctx: CanvasRenderingContext2D;
  private peaks: Uint8Array = new Uint8Array(0);
  private zoom = 1;
  private scroll = 0; // 0..1 of the scrollable range
  private drag: Drag | null = null;
  private readonly canvas: HTMLCanvasElement;
  private readonly store: Store;
  private readonly getTime: () => number;
  private readonly seek: (t: number) => void;
  private readonly newId: () => string;

  constructor(
    canvas: HTMLCanvasElement,
    store: Store,
    getTime: () => number,
    seek: (t: number) => void,
    newId: () => string,
  ) {
    this.canvas = canvas;
    this.store = store;
    this.getTime = getTime;
    this.seek = seek;
    this.newId = newId;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D is not available.');
    this.ctx = ctx;
    canvas.addEventListener('pointerdown', (e) => this.onDown(e));
    canvas.addEventListener('pointermove', (e) => this.onMove(e));
    canvas.addEventListener('pointerup', (e) => this.onUp(e));
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  setPeaks(peaks: Uint8Array): void {
    this.peaks = peaks;
  }

  setZoom(zoom: number): void {
    this.zoom = Math.max(1, zoom);
  }

  setScroll(fraction: number): void {
    this.scroll = Math.max(0, Math.min(1, fraction));
  }

  private get duration(): number {
    return this.store.state.project?.duration ?? 1;
  }

  private viewRange(): [number, number] {
    const span = this.duration / this.zoom;
    const start = (this.duration - span) * this.scroll;
    return [start, start + span];
  }

  private resize(): void {
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(this.canvas.clientWidth * ratio);
    this.canvas.height = Math.round(this.canvas.clientHeight * ratio);
  }

  private xToTime(clientX: number): number {
    const rect = this.canvas.getBoundingClientRect();
    const [a, b] = this.viewRange();
    return a + ((clientX - rect.left) / rect.width) * (b - a);
  }

  private timeToX(t: number): number {
    const [a, b] = this.viewRange();
    return ((t - a) / (b - a)) * this.canvas.clientWidth;
  }

  private hit(clientX: number): { segment: Segment | null; edge: 'start' | 'end' | null } {
    const x = clientX - this.canvas.getBoundingClientRect().left;
    for (const s of this.store.state.segments) {
      if (Math.abs(this.timeToX(s.start) - x) <= EDGE_GRAB_PX) return { segment: s, edge: 'start' };
      if (Math.abs(this.timeToX(s.end) - x) <= EDGE_GRAB_PX) return { segment: s, edge: 'end' };
    }
    const t = this.xToTime(clientX);
    const inside = this.store.state.segments.find((s) => t >= s.start && t < s.end) ?? null;
    return { segment: inside, edge: null };
  }

  private onDown(e: PointerEvent): void {
    if (!this.store.state.project) return;
    this.canvas.setPointerCapture(e.pointerId);
    const { segment, edge } = this.hit(e.clientX);
    if (segment && edge) {
      this.drag = { kind: 'edge', id: segment.id, edge };
      this.store.update({ selectedId: segment.id });
    } else if (segment) {
      this.drag = { kind: 'click', startX: e.clientX, segmentId: segment.id };
    } else {
      const t = this.xToTime(e.clientX);
      this.drag = { kind: 'create', startX: e.clientX, startT: t, currentT: t, moved: false };
    }
  }

  private onMove(e: PointerEvent): void {
    if (!this.drag) {
      const { edge } = this.hit(e.clientX);
      this.canvas.style.cursor = edge ? 'ew-resize' : 'crosshair';
      return;
    }
    const t = Math.max(0, Math.min(this.duration, this.xToTime(e.clientX)));
    if (this.drag.kind === 'edge') {
      const { id, edge } = this.drag;
      this.store.update((s) => ({ segments: setSegmentBounds(s.segments, id, { [edge]: t }, this.duration) }));
    } else if (this.drag.kind === 'create') {
      this.drag = { ...this.drag, currentT: t, moved: this.drag.moved || Math.abs(e.clientX - this.drag.startX) > DRAG_THRESHOLD_PX };
    }
  }

  private onUp(e: PointerEvent): void {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    if (drag.kind === 'create') {
      if (drag.moved) {
        const id = this.newId();
        this.store.update((s) => {
          const segments = addSegment(s.segments, { id, start: drag.startT, end: drag.currentT, speakerId: s.markSpeakerId }, this.duration);
          return { segments, selectedId: segments.some((x) => x.id === id) ? id : s.selectedId };
        });
      } else {
        this.store.update({ selectedId: null });
        this.seek(drag.startT);
      }
    } else if (drag.kind === 'click' && Math.abs(e.clientX - drag.startX) <= DRAG_THRESHOLD_PX) {
      this.store.update({ selectedId: drag.segmentId });
      this.seek(this.xToTime(e.clientX));
    }
  }

  draw(): void {
    const { ctx, canvas } = this;
    const ratio = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = '#121418';
    ctx.fillRect(0, 0, w, hgt);
    const state = this.store.state;
    if (!state.project) return;
    const [a, b] = this.viewRange();
    const mid = hgt / 2 + 8;

    // Speaker turns
    for (const s of state.segments) {
      if (s.end < a || s.start > b) continue;
      const x0 = this.timeToX(s.start);
      const x1 = this.timeToX(s.end);
      const color = speakerColor(state.speakers, s.speakerId);
      ctx.globalAlpha = s.overlap ? 0.18 : 0.28;
      ctx.fillStyle = color;
      ctx.fillRect(x0, 18, x1 - x0, hgt - 18);
      ctx.globalAlpha = 1;
      if (s.overlap) drawHatch(ctx, x0, 18, x1 - x0, hgt - 18);
      ctx.fillStyle = color;
      ctx.fillRect(x0, 18, x1 - x0, 3);
      ctx.strokeStyle = s.id === state.selectedId ? '#FFFFFF' : color;
      ctx.lineWidth = s.id === state.selectedId ? 2 : 1;
      ctx.strokeRect(x0 + 0.5, 18.5, x1 - x0 - 1, hgt - 19);
      ctx.fillStyle = '#E8EAED';
      ctx.font = '11px system-ui, sans-serif';
      const label = s.overlap ? `Overlap · original` : speakerName(state.speakers, s.speakerId);
      if (x1 - x0 > 30) ctx.fillText(label, x0 + 4, 32, x1 - x0 - 8);
    }

    // Original-audio peaks
    ctx.fillStyle = '#5F6672';
    const first = Math.max(0, Math.floor(a * PEAKS_PER_SECOND));
    const last = Math.min(this.peaks.length, Math.ceil(b * PEAKS_PER_SECOND));
    const perPx = (last - first) / w;
    for (let x = 0; x < w; x++) {
      const i0 = first + Math.floor(x * perPx);
      const i1 = Math.max(i0 + 1, first + Math.floor((x + 1) * perPx));
      let peak = 0;
      for (let i = i0; i < i1 && i < this.peaks.length; i++) peak = Math.max(peak, this.peaks[i]);
      const h = (peak / 255) * (hgt - 40);
      ctx.fillRect(x, mid - h / 2, 1, Math.max(1, h));
    }

    // Pending new turn
    if (this.drag?.kind === 'create' && this.drag.moved) {
      const x0 = this.timeToX(Math.min(this.drag.startT, this.drag.currentT));
      const x1 = this.timeToX(Math.max(this.drag.startT, this.drag.currentT));
      ctx.fillStyle = 'rgba(255,255,255,0.15)';
      ctx.fillRect(x0, 18, x1 - x0, hgt - 18);
    }
    if (state.markIn !== null) {
      ctx.fillStyle = '#7CFFB2';
      ctx.fillRect(this.timeToX(state.markIn) - 1, 0, 2, hgt);
    }

    // Time ruler + playhead
    ctx.fillStyle = '#9AA0A6';
    ctx.font = '10px system-ui, sans-serif';
    const step = niceStep((b - a) / 8);
    for (let t = Math.ceil(a / step) * step; t <= b; t += step) {
      const x = this.timeToX(t);
      ctx.fillRect(x, 0, 1, 6);
      ctx.fillText(`${t.toFixed(step < 1 ? 1 : 0)}s`, x + 3, 12);
    }
    const px = this.timeToX(this.getTime());
    ctx.fillStyle = '#FF4D4D';
    ctx.fillRect(px - 1, 0, 2, hgt);
  }
}

function niceStep(raw: number): number {
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  return steps.find((s) => s >= raw) ?? 600;
}

function drawHatch(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  ctx.lineWidth = 1;
  for (let i = -h; i < w; i += 8) {
    ctx.beginPath();
    ctx.moveTo(x + i, y + h);
    ctx.lineTo(x + i + h, y);
    ctx.stroke();
  }
  ctx.restore();
}
