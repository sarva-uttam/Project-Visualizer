// MP4 export: draws every frame with the shared drawing code on a Skia canvas
// and streams raw RGBA frames into FFmpeg (libx264 + AAC).
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm } from 'node:fs/promises';
import { createCanvas, loadImage, type Image } from '@napi-rs/canvas';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS, type SceneSettings } from '../../src/shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../../src/shared/draw.ts';
import { deserializeVisual } from '../../src/shared/visual.ts';
import { FFMPEG_PATH } from '../ffmpeg.ts';
import { registerOverlayFont } from '../fonts.ts';

export type ExportStatus = 'running' | 'encoding' | 'done' | 'failed' | 'cancelled';

export interface ExportJobView {
  readonly id: string;
  readonly projectId: string;
  readonly status: ExportStatus;
  readonly framesDone: number;
  readonly totalFrames: number;
  readonly error: string | null;
  readonly downloadName: string;
}

export interface ExportRequest {
  readonly projectId: string;
  readonly audioFile: string;
  readonly visualFile: string;
  readonly artworkFile: string | null;
  readonly trademarkFile?: string | null;
  readonly scene: SceneSettings;
  readonly duration: number;
  readonly outFile: string;
  readonly downloadName: string;
}

type EncoderProcess = ChildProcessByStdio<Writable, null, Readable>;

interface Job {
  view: ExportJobView;
  readonly request: ExportRequest;
  child: EncoderProcess | null;
  cancelled: boolean;
}

const STDERR_TAIL_CHARS = 3000;
const MAX_FINISHED_JOBS = 20;
const ACTIVE: readonly ExportStatus[] = ['running', 'encoding'];

export function ffmpegExportArgs(audioFile: string, duration: number, outFile: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${CANVAS_WIDTH}x${CANVAS_HEIGHT}`, '-framerate', String(FPS), '-i', 'pipe:0',
    '-i', audioFile,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
    '-t', duration.toFixed(6),
    '-movflags', '+faststart',
    '-f', 'mp4', outFile,
  ];
}

export class ExportManager {
  private readonly jobs = new Map<string, Job>();

  start(request: ExportRequest): ExportJobView {
    const busy = [...this.jobs.values()].some((j) => j.view.projectId === request.projectId && ACTIVE.includes(j.view.status));
    if (busy) throw new Error('An export is already running for this project. Cancel it or wait for it to finish.');
    const id = randomUUID();
    const job: Job = {
      view: {
        id,
        projectId: request.projectId,
        status: 'running',
        framesDone: 0,
        totalFrames: Math.ceil(request.duration * FPS),
        error: null,
        downloadName: request.downloadName,
      },
      request,
      child: null,
      cancelled: false,
    };
    this.jobs.set(id, job);
    this.prune();
    void this.run(job);
    return job.view;
  }

  get(id: string): ExportJobView | undefined {
    return this.jobs.get(id)?.view;
  }

  outFile(id: string): string | undefined {
    const job = this.jobs.get(id);
    return job?.view.status === 'done' ? job.request.outFile : undefined;
  }

  cancel(id: string): ExportJobView | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (ACTIVE.includes(job.view.status)) {
      job.cancelled = true;
      job.child?.kill('SIGKILL');
      job.view = { ...job.view, status: 'cancelled' };
    }
    return job.view;
  }

  private prune(): void {
    const finished = [...this.jobs.values()].filter((j) => !ACTIVE.includes(j.view.status));
    for (const job of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_JOBS))) this.jobs.delete(job.view.id);
  }

  private async run(job: Job): Promise<void> {
    const tmp = `${job.request.outFile}.part.mp4`;
    try {
      await this.encode(job, tmp);
      if (job.cancelled) throw new Error('cancelled');
      await rename(tmp, job.request.outFile);
      job.view = { ...job.view, status: 'done', framesDone: job.view.totalFrames };
    } catch (err) {
      await rm(tmp, { force: true });
      job.view = job.cancelled
        ? { ...job.view, status: 'cancelled' }
        : { ...job.view, status: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      job.child = null;
    }
  }

  private async encode(job: Job, tmp: string): Promise<void> {
    const { request } = job;
    const visual = deserializeVisual(await readFile(request.visualFile));
    const artwork: Image | null = request.artworkFile ? await loadImage(await readFile(request.artworkFile)) : null;
    const trademark: Image | null = request.trademarkFile ? await loadImage(await readFile(request.trademarkFile)) : null;
    registerOverlayFont();
    const base = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    drawBase(base.getContext('2d') as unknown as DrawContext<Image>, request.scene, artwork, trademark);
    const frame = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    const frameCtx = frame.getContext('2d');
    const ctx = frameCtx as unknown as DrawContext<unknown>;

    const child: EncoderProcess = spawn(FFMPEG_PATH, ffmpegExportArgs(request.audioFile, request.duration, tmp), {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    job.child = child;
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-STDERR_TAIL_CHARS);
    });
    let spawnError: Error | null = null;
    const exited = new Promise<number | null>((resolve) => {
      child.on('error', (err) => {
        spawnError = err; // e.g. FFMPEG_PATH points nowhere
        resolve(null);
      });
      child.on('close', (code) => resolve(code));
    });
    child.stdin.on('error', () => {
      /* EPIPE when ffmpeg stops early; reported via the exit code below */
    });

    try {
      for (let n = 0; n < job.view.totalFrames; n++) {
        if (job.cancelled || child.exitCode !== null || spawnError) break;
        composeFrame(ctx, base, request.scene, visual, n / FPS);
        const pixels = frameCtx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
        if (!child.stdin.write(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength))) {
          await waitForDrain(child);
        }
        job.view = { ...job.view, framesDone: n + 1 };
      }
    } catch (err) {
      child.kill('SIGKILL'); // never leave ffmpeg waiting on stdin
      await exited;
      throw err;
    }
    child.stdin.end();
    if (!job.cancelled) job.view = { ...job.view, status: 'encoding' };
    const code = await exited;
    if (job.cancelled) return;
    if (spawnError) throw new Error(`Could not start FFmpeg: ${(spawnError as Error).message}`);
    if (code !== 0) {
      const detail = stderr.trim().split('\n').slice(-3).join(' | ') || 'no details';
      throw new Error(`FFmpeg failed while encoding the MP4 (exit code ${code}): ${detail}`);
    }
  }
}

function waitForDrain(child: EncoderProcess): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      child.stdin.off('drain', done);
      child.off('close', done);
      resolve();
    };
    child.stdin.once('drain', done);
    child.once('close', done);
  });
}
