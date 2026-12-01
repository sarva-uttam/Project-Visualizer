// On-disk project storage under data/projects/<id>/. Everything stays local.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadImage } from '@napi-rs/canvas';
import { decodeWav, mixToMono, type PcmAudio } from '../src/shared/wav.ts';
import { buildVisualData, serializeVisual } from '../src/shared/visual.ts';
import { detectImageType, sanitizeFilename } from '../src/shared/files.ts';
import { ffmpeg, probe } from './ffmpeg.ts';

export const SAMPLE_RATE = 48000;
const MAX_CHANNELS = 2;
/** Audio is held in memory, so cap the length. */
export const MAX_DURATION_SECONDS = 30 * 60;
const ID_PATTERN = /^[0-9a-f-]{36}$/;

export interface ProjectMeta {
  readonly id: string;
  readonly filename: string;
  readonly duration: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly artwork: StoredImage | null;
  /** Small logo drawn at the bottom right; separate from the full-canvas artwork. */
  readonly trademark?: StoredImage | null;
  /** Only in projects saved by older versions (voice processing); ignored. */
  readonly renderVersion?: number;
}

export interface StoredImage {
  readonly file: string;
  readonly version: number;
  readonly width: number;
  readonly height: number;
}

export type ImageKind = 'artwork' | 'trademark';

const ORIGINAL_VISUAL = 'visual-original.bin';

interface LoadedAudio {
  readonly audio: PcmAudio;
  readonly mono: Float32Array;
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
      await writeAtomic(join(dir, ORIGINAL_VISUAL), serializeVisual(buildVisualData(loaded.mono, SAMPLE_RATE)));
      const duration = loaded.audio.channels[0].length / SAMPLE_RATE;
      if (duration < 0.5) throw new UserError('The recording is too short (under half a second).');
      const meta: ProjectMeta = {
        id,
        filename: sanitizeFilename(filename),
        duration,
        sampleRate: SAMPLE_RATE,
        channels,
        artwork: null,
        trademark: null,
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
    const loaded = { audio, mono: mixToMono(audio.channels) };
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

  /** Waveform data for the imported audio, built at import. */
  originalVisualFile(id: string): string {
    const file = join(this.dir(id), ORIGINAL_VISUAL);
    if (!existsSync(file)) throw new UserError('Waveform data for the original audio is missing. Please import the MP3 again.', 404);
    return file;
  }

  /** The decoded audio and its waveform data: what plays in the editor and goes into the MP4. */
  originalFiles(id: string): { wav: string; visual: string } {
    const wav = join(this.dir(id), 'original.wav');
    if (!existsSync(wav)) throw new UserError('The decoded audio is missing. Please import the MP3 again.', 404);
    return { wav, visual: this.originalVisualFile(id) };
  }

  /** Stores (or replaces) the artwork or trademark image. The bytes are kept as uploaded, so PNG/WebP transparency survives. */
  async setImage(id: string, kind: ImageKind, bytes: Uint8Array): Promise<ProjectMeta> {
    await this.meta(id);
    const type = detectImageType(bytes);
    if (!type) throw new UserError(`${label(kind)} must be a JPG, PNG or WebP image.`);
    const image = await loadImage(Buffer.from(bytes)).catch(() => null);
    if (!image || image.width < 1 || image.height < 1) throw new UserError('This image could not be read. Try exporting it again as JPG or PNG.');
    return this.serialize(id, async () => {
      const meta = await this.meta(id);
      const dir = this.dir(id);
      const previous = meta[kind] ?? null;
      const version = (previous?.version ?? 0) + 1;
      const file = `${kind}-${version}.${type}`;
      await writeAtomic(join(dir, file), bytes);
      const next: ProjectMeta = { ...meta, [kind]: { file, version, width: image.width, height: image.height } };
      await this.writeMeta(next);
      if (previous) await rm(join(dir, previous.file), { force: true });
      return next;
    });
  }

  clearImage(id: string, kind: ImageKind): Promise<ProjectMeta> {
    return this.serialize(id, async () => {
      const meta = await this.meta(id);
      const previous = meta[kind] ?? null;
      const next: ProjectMeta = { ...meta, [kind]: null };
      await this.writeMeta(next);
      if (previous) await rm(join(this.dir(id), previous.file), { force: true });
      return next;
    });
  }

  setArtwork(id: string, bytes: Uint8Array): Promise<ProjectMeta> {
    return this.setImage(id, 'artwork', bytes);
  }

  clearArtwork(id: string): Promise<ProjectMeta> {
    return this.clearImage(id, 'artwork');
  }
}

function label(kind: ImageKind): string {
  return kind === 'artwork' ? 'Artwork' : 'The trademark image';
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
