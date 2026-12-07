// MP4 export: renders the edited audio (and radio effect), draws every frame
// with the shared drawing code on a Skia canvas and streams raw RGBA frames
// into FFmpeg (libx264 + AAC).
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { copyFile, link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { ImageData, createCanvas, loadImage, type Image, type SKRSContext2D } from '@napi-rs/canvas';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS, type SceneSettings } from '../../src/shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../../src/shared/draw.ts';
import type { ClipRange } from '../../src/shared/edits.ts';
import type { RadioSettings } from '../../src/shared/radio.ts';
import type { SpeedSettings } from '../../src/shared/speed.ts';
import { analyseTrack, trackSteps } from '../../src/shared/track.ts';
import { decodeWav, encodeWav } from '../../src/shared/wav.ts';
import { FFMPEG_PATH } from '../ffmpeg.ts';
import { registerOverlayFont } from '../fonts.ts';
import { backgroundFrames, planBackground } from './background.ts';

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
  /** The decoded recording; it is only read. */
  readonly sourceFile: string;
  readonly clips: readonly ClipRange[];
  readonly radio: RadioSettings;
  readonly speed: SpeedSettings;
  readonly artworkFile: string | null;
  /** Background video, shown instead of the artwork image. Its own sound is never used. */
  readonly videoFile?: string | null;
  readonly trademarkFile?: string | null;
  readonly scene: SceneSettings;
  /** Length of the finished audio (edited, at its new speed), in seconds. */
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
    // HD colour, and labelled as such, so players show the same colours as the preview.
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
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
    const audioFile = `${job.request.outFile}.part.wav`;
    const videoCopy = `${job.request.outFile}.part.background`;
    let background: BackgroundVideo | null = null;
    try {
      const { videoFile, scene } = job.request;
      if (videoFile && scene.background === 'artwork') {
        // Keeps the file available if the background is replaced while this export runs.
        await link(videoFile, videoCopy).catch(() => copyFile(videoFile, videoCopy));
        background = await openBackground(videoCopy, scene);
      }
      await this.encode(job, tmp, audioFile, background);
      if (job.cancelled) throw new Error('cancelled');
      await rename(tmp, job.request.outFile);
      job.view = { ...job.view, status: 'done', framesDone: job.view.totalFrames };
    } catch (err) {
      await rm(tmp, { force: true });
      job.view = job.cancelled
        ? { ...job.view, status: 'cancelled' }
        : { ...job.view, status: 'failed', error: err instanceof Error ? err.message : String(err) };
    } finally {
      await background?.close();
      await rm(audioFile, { force: true });
      await rm(videoCopy, { force: true });
      job.child = null;
    }
  }

  private async encode(job: Job, tmp: string, audioFile: string, background: BackgroundVideo | null): Promise<void> {
    const { request } = job;
    // Images first: they may be replaced while the audio is being prepared.
    const artwork: Image | null = request.artworkFile ? await loadImage(await readFile(request.artworkFile)) : null;
    const trademark: Image | null = request.trademarkFile ? await loadImage(await readFile(request.trademarkFile)) : null;
    const steps = trackSteps(decodeWav(await readFile(request.sourceFile)), request.clips, request.radio, request.speed);
    let step = steps.next();
    while (!step.done) {
      await new Promise((resolve) => setImmediate(resolve)); // answer status and cancel requests
      if (job.cancelled) return;
      step = steps.next();
    }
    const audio = step.value;
    await writeFile(audioFile, encodeWav(audio));
    const visual = analyseTrack(audio);
    registerOverlayFont();
    if (job.cancelled) return;
    const base = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    drawBase(base.getContext('2d') as unknown as DrawContext<Image>, request.scene, artwork, trademark, background !== null);
    const frame = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
    const frameCtx = frame.getContext('2d');
    const ctx = frameCtx as unknown as DrawContext<unknown>;

    const child: EncoderProcess = spawn(FFMPEG_PATH, ffmpegExportArgs(audioFile, request.duration, tmp), {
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
        await background?.advance();
        composeFrame(ctx, base, request.scene, visual, n / FPS, background && (() => background.draw(frameCtx)));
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

interface BackgroundVideo {
  /** Loads the picture for the next output frame. */
  advance(): Promise<void>;
  draw(ctx: SKRSContext2D): void;
  close(): Promise<void>;
}

async function openBackground(file: string, scene: SceneSettings): Promise<BackgroundVideo> {
  const plan = await planBackground(file, scene.framing);
  const frames = backgroundFrames(file, plan);
  const picture = createCanvas(plan.width, plan.height);
  const { x, y, width, height } = plan.target;
  return {
    advance: async () => {
      const { value } = await frames.next();
      if (value) picture.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(value.buffer, value.byteOffset, value.byteLength), plan.width, plan.height), 0, 0);
    },
    draw: (ctx) => ctx.drawImage(picture, x, y, width, height),
    close: async () => void (await frames.return()),
  };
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
