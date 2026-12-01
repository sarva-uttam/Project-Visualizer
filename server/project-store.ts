// On-disk project storage under data/projects/<id>/. Everything stays local.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadImage } from '@napi-rs/canvas';
import { decodeWav, encodeWav16, mixToMono, type PcmAudio } from '../src/shared/wav.ts';
import { buildVisualData, serializeVisual } from '../src/shared/visual.ts';
import type { Segment } from '../src/shared/segments.ts';
import type { Speaker } from '../src/shared/speakers.ts';
import { ffmpeg, probe } from './ffmpeg.ts';
import { renderProcessed, SliceCache, type SpeakerAnalysis } from './audio/process.ts';

export const SAMPLE_RATE = 48000;
const MAX_CHANNELS = 2;
const KEEP_RENDER_VERSIONS = 3;
/** Audio is processed in memory (measured ~1.3 GB peak for 10 min of stereo), so cap the length. */
export const MAX_DURATION_SECONDS = 30 * 60;
const ID_PATTERN = /^[0-9a-f-]{36}$/;

export type ArtworkType = 'jpg' | 'png' | 'webp';

export interface ProjectMeta {
  readonly id: string;
  readonly filename: string;
  readonly duration: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly artwork: { readonly file: string; readonly version: number; readonly width: number; readonly height: number } | null;
  readonly renderVersion: number;
}

export interface RenderOutcome {
  readonly version: number;
  readonly analysis: SpeakerAnalysis[];
  readonly processedTurns: number;
}

interface LoadedAudio {
  readonly audio: PcmAudio;
  readonly mono: Float32Array;
  readonly cache: SliceCache;
}

export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export class ProjectStore {
  readonly root: string;
  private readonly audio = new Map<string, LoadedAudio>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.root = resolve(dataDir, 'projects');
  }

  dir(id: string): string {
    if (!ID_PATTERN.test(id)) throw new UserError('Invalid project id', 404);
    return join(this.root, id);
  }

  async create(filename: string, mp3: Uint8Array): Promise<ProjectMeta> {
    const id = randomUUID();
    const dir = this.dir(id);
    await mkdir(join(dir, 'exports'), { recursive: true });
    try {
      const source = join(dir, 'source.mp3');
      await writeFile(source, mp3);
      const info = await probe(source).catch(() => null);
      const stream = info?.streams.find((s) => s.codec_type === 'audio');
      if (!stream) throw new UserError('This file does not contain readable audio. Please choose an MP3.');
      const probedDuration = Number(info?.format.duration ?? stream.duration ?? 0);
      if (probedDuration > MAX_DURATION_SECONDS) {
        throw new UserError(`This recording is ${Math.round(probedDuration / 60)} minutes long. The limit is ${MAX_DURATION_SECONDS / 60} minutes; please trim it first.`);
      }
      const channels = Math.min(MAX_CHANNELS, Math.max(1, stream.channels ?? 1));
      const wav = join(dir, 'original.wav');
      await ffmpeg(['-y', '-i', source, '-vn', '-ar', String(SAMPLE_RATE), '-ac', String(channels), '-c:a', 'pcm_s16le', wav]);
      const loaded = await this.loadAudio(id);
      const duration = loaded.audio.channels[0].length / SAMPLE_RATE;
      if (duration < 0.5) throw new UserError('The recording is too short (under half a second).');
      const meta: ProjectMeta = {
        id,
        filename: sanitizeFilename(filename),
        duration,
        sampleRate: SAMPLE_RATE,
        channels,
        artwork: null,
        renderVersion: 0,
      };
      await this.writeMeta(meta);
      return meta;
    } catch (err) {
      this.audio.delete(id);
      await rm(dir, { recursive: true, force: true });
      if (err instanceof UserError) throw err;
      throw new UserError(`Could not decode this MP3: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async meta(id: string): Promise<ProjectMeta> {
    const file = join(this.dir(id), 'meta.json');
    if (!existsSync(file)) throw new UserError('Project not found', 404);
    return JSON.parse(await readFile(file, 'utf8')) as ProjectMeta;
  }

  private async writeMeta(meta: ProjectMeta): Promise<void> {
    await writeAtomic(join(this.dir(meta.id), 'meta.json'), JSON.stringify(meta, null, 2));
  }

  private async loadAudio(id: string): Promise<LoadedAudio> {
    const hit = this.audio.get(id);
    if (hit) return hit;
    const audio = decodeWav(await readFile(join(this.dir(id), 'original.wav')));
    const loaded = { audio, mono: mixToMono(audio.channels), cache: new SliceCache() };
    this.audio.clear(); // keep only one project's audio in memory
    this.audio.set(id, loaded);
    return loaded;
  }

  /** Overview peaks for the timeline: one byte (0–255) per 10 ms. */
  async peaks(id: string): Promise<Uint8Array> {
    const { mono } = await this.loadAudio(id);
    const bin = SAMPLE_RATE / 100;
    const out = new Uint8Array(Math.ceil(mono.length / bin));
    for (let k = 0; k < out.length; k++) {
      let peak = 0;
      for (let i = k * bin; i < Math.min(mono.length, (k + 1) * bin); i++) peak = Math.max(peak, Math.abs(mono[i]));
      out[k] = Math.min(255, Math.round(peak * 255));
    }
    return out;
  }

  /**
   * Runs every change to a project's meta.json one at a time, so a render and
   * an artwork upload can never overwrite each other's fields.
   */
  private serialize<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(id, next);
    return next;
  }

  /** Renders processed audio + waveform data. */
  render(id: string, speakers: readonly Speaker[], segments: readonly Segment[]): Promise<RenderOutcome> {
    return this.serialize(id, () => this.renderNow(id, speakers, segments));
  }

  private async renderNow(id: string, speakers: readonly Speaker[], segments: readonly Segment[]): Promise<RenderOutcome> {
    const { audio, mono, cache } = await this.loadAudio(id);
    const result = await renderProcessed(audio, mono, speakers, segments, cache);
    const meta = await this.meta(id);
    const version = meta.renderVersion + 1;
    const dir = this.dir(id);
    const processed: PcmAudio = { sampleRate: audio.sampleRate, channels: result.channels };
    await writeAtomic(join(dir, `processed-${version}.wav`), encodeWav16(processed));
    await writeAtomic(join(dir, `visual-${version}.bin`), serializeVisual(buildVisualData(mixToMono(result.channels), audio.sampleRate)));
    await this.writeMeta({ ...meta, renderVersion: version });
    await this.pruneRenders(id, version);
    return { version, analysis: result.analysis, processedTurns: result.processedTurns };
  }

  private async pruneRenders(id: string, current: number): Promise<void> {
    const dir = this.dir(id);
    for (const name of await readdir(dir)) {
      const match = /^(?:processed|visual)-(\d+)\.(?:wav|bin)$/.exec(name);
      if (match && Number(match[1]) <= current - KEEP_RENDER_VERSIONS) await rm(join(dir, name), { force: true });
    }
  }

  renderFiles(id: string, version: number): { wav: string; visual: string } {
    if (!Number.isInteger(version) || version < 1) throw new UserError('Invalid render version', 404);
    const dir = this.dir(id);
    const files = { wav: join(dir, `processed-${version}.wav`), visual: join(dir, `visual-${version}.bin`) };
    if (!existsSync(files.wav) || !existsSync(files.visual)) throw new UserError('That processed version is no longer available. Wait for processing to finish and try again.', 409);
    return files;
  }

  async setArtwork(id: string, bytes: Uint8Array): Promise<ProjectMeta> {
    await this.meta(id);
    const type = detectImageType(bytes);
    if (!type) throw new UserError('Artwork must be a JPG, PNG or WebP image.');
    const image = await loadImage(Buffer.from(bytes)).catch(() => null);
    if (!image || image.width < 1 || image.height < 1) throw new UserError('This image could not be read. Try exporting it again as JPG or PNG.');
    return this.serialize(id, async () => {
      const meta = await this.meta(id);
      const dir = this.dir(id);
      const version = (meta.artwork?.version ?? 0) + 1;
      const file = `artwork-${version}.${type}`;
      await writeAtomic(join(dir, file), bytes);
      const next: ProjectMeta = { ...meta, artwork: { file, version, width: image.width, height: image.height } };
      await this.writeMeta(next);
      if (meta.artwork) await rm(join(dir, meta.artwork.file), { force: true });
      return next;
    });
  }

  clearArtwork(id: string): Promise<ProjectMeta> {
    return this.serialize(id, async () => {
      const meta = await this.meta(id);
      const next: ProjectMeta = { ...meta, artwork: null };
      await this.writeMeta(next);
      if (meta.artwork) await rm(join(this.dir(id), meta.artwork.file), { force: true });
      return next;
    });
  }
}

/** Writes to a uniquely named temp file, then renames, so readers never see a half-written file. */
async function writeAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export function detectImageType(bytes: Uint8Array): ArtworkType | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  const ascii = (a: number, b: number): string => String.fromCharCode(...bytes.subarray(a, b));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}

export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'audio.mp3';
  const cleaned = base.replace(/[^\w .()-]/g, '_').slice(0, 120);
  return cleaned || 'audio.mp3';
}
