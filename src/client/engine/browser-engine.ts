// Engine for the GitHub Pages build: everything happens in this browser tab.
// The MP3 is decoded here (decodeAudioData only exists on the page), then the
// audio moves to a Web Worker for waveform data and MP4 export.
import type { Engine, EngineProject, ExportHandle, ExportUpdate } from './types.ts';
import type { ExportResult, LoadResult, WorkerReply, WorkerRequest } from './messages.ts';
import type { ExportJob, ImageKind, ProjectInfo } from '../api.ts';
import type { SceneSettings } from '../../shared/scene.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS } from '../../shared/scene.ts';
import { deserializeVisual } from '../../shared/visual.ts';
import { detectImageType, exportFileName, sanitizeFilename } from '../../shared/files.ts';
import { VIDEO_BITRATE, AUDIO_BITRATE } from './browser-export.ts';

export const SAMPLE_RATE = 48000;
export const MAX_CHANNELS = 2;
/** Measured limit for the browser build; see README "Browser limits". */
export const MAX_BROWSER_DURATION_SECONDS = 20 * 60;
export const MAX_MP3_BYTES = 200 * 1024 * 1024;
export const MAX_ARTWORK_BYTES = 40 * 1024 * 1024;

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type Request = DistributiveOmit<WorkerRequest, 'id'>;
type Hardware = 'prefer-software' | 'no-preference';

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error & { cancelled?: boolean }): void;
  onProgress?: (done: number, total: number) => void;
}

const UNSUPPORTED =
  'This browser cannot create the MP4 (H.264 video with AAC audio) on this device. Use a current Chrome or Edge on Windows or macOS, or run the local version of the app (see README).';

export class BrowserEngine implements Engine {
  readonly kind = 'browser' as const;
  readonly privacyNote = 'Everything happens in this browser tab. Your MP3, artwork and video never leave this device.';
  private readonly worker: Worker;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private info: ProjectInfo | null = null;
  private readonly images: Record<ImageKind, Blob | null> = { artwork: null, trademark: null };
  private readonly urls: string[] = [];
  private hardware: Hardware | null = null;

  constructor() {
    this.worker = new Worker(new URL('./browser-worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (event: MessageEvent<WorkerReply>) => this.onReply(event.data);
    this.worker.onerror = (event) => {
      for (const p of this.pending.values()) p.reject(new Error(`Processing stopped unexpectedly: ${event.message || 'the browser ran out of memory?'}`));
      this.pending.clear();
    };
  }

  private onReply(msg: WorkerReply): void {
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.kind === 'progress') {
      p.onProgress?.(msg.done, msg.total);
      return;
    }
    this.pending.delete(msg.id);
    if (msg.kind === 'ok') p.resolve(msg.result);
    else p.reject(Object.assign(new Error(msg.error), { cancelled: msg.cancelled }));
  }

  private call<T>(req: Request, transfer: Transferable[] = [], onProgress?: (done: number, total: number) => void): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      this.worker.postMessage({ ...req, id }, transfer);
    });
  }

  /** Keeps the last few object URLs alive (the player may still be using them) and frees older ones. */
  private track(url: string): string {
    this.urls.push(url);
    while (this.urls.length > 6) URL.revokeObjectURL(this.urls.shift()!);
    return url;
  }

  async exportSupport(): Promise<string | null> {
    if (typeof VideoEncoder === 'undefined' || typeof AudioEncoder === 'undefined') return UNSUPPORTED;
    const channels = this.info?.channels ?? 1;
    const aac = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: SAMPLE_RATE, numberOfChannels: channels, bitrate: AUDIO_BITRATE }).catch(() => null);
    if (!aac?.supported) return UNSUPPORTED;
    this.hardware = await chooseVideoEncoder();
    return this.hardware ? null : UNSUPPORTED;
  }

  async importAudio(file: File): Promise<EngineProject> {
    if (!/\.mp3$/i.test(file.name)) throw new Error('Please choose an MP3 file (.mp3).');
    if (file.size === 0) throw new Error('The selected file is empty.');
    if (file.size > MAX_MP3_BYTES) throw new Error(`This MP3 is larger than ${MAX_MP3_BYTES / 1024 / 1024} MB, the limit for the browser version.`);
    const decoded = await decodeMp3(file);
    if (decoded.duration > MAX_BROWSER_DURATION_SECONDS) {
      throw new Error(
        `This recording is ${Math.round(decoded.duration / 60)} minutes long. The browser version handles up to ${MAX_BROWSER_DURATION_SECONDS / 60} minutes; trim it first or use the local version.`,
      );
    }
    if (decoded.duration < 0.5) throw new Error('The recording is too short (under half a second).');
    const channels = toTransferableChannels(decoded);
    const loadResult = await this.call<LoadResult>({ type: 'load', sampleRate: SAMPLE_RATE, channels }, channels.map((c) => c.buffer));
    this.images.artwork = null;
    this.images.trademark = null;
    this.info = {
      id: crypto.randomUUID(),
      filename: sanitizeFilename(file.name),
      duration: decoded.length / SAMPLE_RATE,
      sampleRate: SAMPLE_RATE,
      channels: channels.length,
      artwork: null,
      trademark: null,
    };
    const audioUrl = this.track(URL.createObjectURL(new Blob([loadResult.wav], { type: 'audio/wav' })));
    return { info: this.info, audioUrl, peaks: new Uint8Array(loadResult.peaks), visual: deserializeVisual(loadResult.visual) };
  }

  async setImage(kind: ImageKind, file: File): Promise<{ info: ProjectInfo; url: string }> {
    if (!this.info) throw new Error('Import an MP3 first.');
    if (file.size > MAX_ARTWORK_BYTES) throw new Error('That image is larger than 40 MB.');
    if (!detectImageType(new Uint8Array(await file.slice(0, 16).arrayBuffer()))) {
      throw new Error(`${kind === 'artwork' ? 'Artwork' : 'The trademark image'} must be a JPG, PNG or WebP image.`);
    }
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) throw new Error('This image could not be read. Try exporting it again as JPG or PNG.');
    const { width, height } = bitmap;
    bitmap.close();
    this.images[kind] = file;
    this.info = { ...this.info, [kind]: { version: (this.info[kind]?.version ?? 0) + 1, width, height } };
    return { info: this.info, url: this.track(URL.createObjectURL(file)) };
  }

  async clearImage(kind: ImageKind): Promise<ProjectInfo> {
    if (!this.info) throw new Error('Import an MP3 first.');
    this.images[kind] = null;
    this.info = { ...this.info, [kind]: null };
    return this.info;
  }

  async startExport(scene: SceneSettings, onUpdate: (u: ExportUpdate) => void): Promise<ExportHandle> {
    if (!this.info) throw new Error('Import an MP3 first.');
    const problem = await this.exportSupport();
    if (problem) throw new Error(problem);
    const info = this.info;
    const totalFrames = Math.ceil(info.duration * FPS);
    let job: ExportJob = { id: crypto.randomUUID(), status: 'running', framesDone: 0, totalFrames, error: null, downloadName: exportFileName(info.filename) };
    const emit = (patch: Partial<ExportJob>, downloadUrl: string | null = null): void => {
      job = { ...job, ...patch };
      onUpdate({ ...job, downloadUrl });
    };
    emit({});
    const artwork = this.images.artwork ? await createImageBitmap(this.images.artwork) : null;
    const trademark = this.images.trademark ? await createImageBitmap(this.images.trademark) : null;
    this.call<ExportResult>(
      { type: 'export', scene, artwork, trademark, hardwareAcceleration: this.hardware ?? 'no-preference' },
      [artwork, trademark].filter((b): b is ImageBitmap => b !== null),
      (done, total) => emit({ framesDone: done, status: done >= total ? 'encoding' : 'running' }),
    )
      .then((r) => {
        const url = this.track(URL.createObjectURL(new Blob([r.mp4], { type: 'video/mp4' })));
        emit({ status: 'done', framesDone: totalFrames }, url);
      })
      .catch((err: Error & { cancelled?: boolean }) => {
        emit(err.cancelled ? { status: 'cancelled' } : { status: 'failed', error: err.message });
      });
    return {
      cancel: async () => {
        await this.call({ type: 'cancel-export' });
      },
    };
  }
}

async function decodeMp3(file: File): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    return await ctx.decodeAudioData(bytes);
  } catch {
    throw new Error('This file could not be decoded as an MP3. Is it a valid audio file?');
  } finally {
    void ctx.close();
  }
}

/** Copies (and, above two channels, mixes down) the decoded audio into transferable arrays. */
function toTransferableChannels(decoded: AudioBuffer): Float32Array[] {
  const count = Math.min(MAX_CHANNELS, decoded.numberOfChannels);
  if (decoded.numberOfChannels <= MAX_CHANNELS) {
    return Array.from({ length: count }, (_v, c) => {
      const out = new Float32Array(decoded.length);
      decoded.copyFromChannel(out, c);
      return out;
    });
  }
  const mixed = [new Float32Array(decoded.length), new Float32Array(decoded.length)];
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const data = decoded.getChannelData(c);
    const target = mixed[c % 2];
    for (let i = 0; i < data.length; i++) target[i] += data[i] / Math.ceil(decoded.numberOfChannels / 2);
  }
  return mixed;
}

/**
 * Prefer the browser's software H.264 encoder: on Windows Chrome/Edge it gave
 * standard-range colour and no blurry first second in testing, while the
 * hardware encoder did not. Falls back to whatever the browser offers.
 */
async function chooseVideoEncoder(): Promise<Hardware | null> {
  const base = { codec: 'avc1.640028', width: CANVAS_WIDTH, height: CANVAS_HEIGHT, bitrate: VIDEO_BITRATE, framerate: FPS };
  for (const hardwareAcceleration of ['prefer-software', 'no-preference'] as const) {
    const r = await VideoEncoder.isConfigSupported({ ...base, hardwareAcceleration }).catch(() => null);
    if (r?.supported) return hardwareAcceleration;
  }
  return null;
}
