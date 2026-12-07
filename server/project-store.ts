// On-disk project storage under data/projects/<id>/. Everything stays local.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { loadImage } from '@napi-rs/canvas';
import { IMAGE_TOO_LARGE, MAX_IMAGE_BYTES, WRONG_BACKGROUND_TYPE, audioExtension, decodeFailure, detectImageType, detectVideoType, isProtected, m4aCodec, sanitizeFilename, type VideoType } from '../src/shared/files.ts';
import { ffmpeg, probe } from './ffmpeg.ts';
import { readVideoDetails } from './video/background.ts';

export const SAMPLE_RATE = 48000;
const MAX_CHANNELS = 2;
/** Audio is held in memory, so cap the length. */
export const MAX_DURATION_SECONDS = 30 * 60;
const ORIGINAL_WAV = 'original.wav';
const WAV_HEADER_BYTES = 44;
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
  /** Only for a background video: frames (30 per second) until it starts over. */
  readonly frames?: number;
}

export type ImageKind = 'artwork' | 'trademark';

export class UserError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export class ProjectStore {
  readonly root: string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(dataDir: string) {
    this.root = resolve(dataDir, 'projects');
  }

  dir(id: string): string {
    if (!ID_PATTERN.test(id)) throw new UserError('Invalid project id', 404);
    return join(this.root, id);
  }

  async create(filename: string, bytes: Uint8Array): Promise<ProjectMeta> {
    const id = randomUUID();
    const dir = this.dir(id);
    await mkdir(join(dir, 'exports'), { recursive: true });
    try {
      const source = join(dir, `source.${audioExtension(filename)}`);
      await writeFile(source, bytes);
      const info = await probe(source).catch(() => null);
      const stream = info?.streams.find((s) => s.codec_type === 'audio');
      const codec = m4aCodec(bytes);
      const failure = (): UserError => new UserError(decodeFailure(filename, codec, 'the local server'));
      if (!stream || isProtected(codec)) throw failure();
      const probedDuration = Number(info?.format.duration ?? stream.duration ?? 0);
      if (probedDuration > MAX_DURATION_SECONDS) {
        throw new UserError(`This recording is ${Math.round(probedDuration / 60)} minutes long. The limit is ${MAX_DURATION_SECONDS / 60} minutes; please trim it first.`);
      }
      const channels = Math.min(MAX_CHANNELS, Math.max(1, stream.channels ?? 1));
      const wav = join(dir, ORIGINAL_WAV);
      await ffmpeg(['-y', '-i', source, '-map', '0:a:0', '-ar', String(SAMPLE_RATE), '-ac', String(channels), '-c:a', 'pcm_s16le', '-bitexact', wav]).catch(() => {
        throw failure();
      });
      // -bitexact writes a plain 44-byte header, so the size gives the exact length.
      const duration = ((await stat(wav)).size - WAV_HEADER_BYTES) / (2 * channels * SAMPLE_RATE);
      if (duration < 0.5) throw new UserError('The recording is too short (under half a second).');
      const meta: ProjectMeta = { id, filename: sanitizeFilename(filename), duration, sampleRate: SAMPLE_RATE, channels, artwork: null, trademark: null };
      await this.writeMeta(meta);
      return meta;
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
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

  /**
   * Runs every change to a project's meta.json one at a time, so two image
   * uploads can never overwrite each other's fields.
   */
  private serialize<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.queues.set(id, next);
    return next;
  }

  /** The decoded recording. Edits are applied to it at export; the file itself never changes. */
  originalWav(id: string): string {
    const wav = join(this.dir(id), ORIGINAL_WAV);
    if (!existsSync(wav)) throw new UserError('The decoded audio is missing. Please import the recording again.', 404);
    return wav;
  }

  /** Stores (or replaces) the background photo or video, or the trademark. The bytes are kept as uploaded, so PNG/WebP transparency survives. */
  async setImage(id: string, kind: ImageKind, bytes: Uint8Array): Promise<ProjectMeta> {
    await this.meta(id);
    const videoType = kind === 'artwork' ? detectVideoType(bytes) : null;
    if (videoType) return this.setVideo(id, videoType, bytes);
    const type = detectImageType(bytes);
    if (!type) throw new UserError(kind === 'artwork' ? WRONG_BACKGROUND_TYPE : 'The trademark must be a JPG, PNG or WebP image.');
    if (bytes.length > MAX_IMAGE_BYTES) throw new UserError(IMAGE_TOO_LARGE, 413);
    const image = await loadImage(Buffer.from(bytes)).catch(() => null);
    if (!image || image.width < 1 || image.height < 1) throw new UserError('This image could not be read. Try exporting it again as JPG or PNG.');
    return this.keep(id, kind, type, { width: image.width, height: image.height }, (file) => writeAtomic(file, bytes));
  }

  private async setVideo(id: string, type: VideoType, bytes: Uint8Array): Promise<ProjectMeta> {
    const upload = join(this.dir(id), `upload-${randomUUID()}.${type}`);
    try {
      await writeFile(upload, bytes);
      const details = await readVideoDetails(upload).catch((err: unknown) => {
        throw new UserError(err instanceof Error ? err.message : String(err));
      });
      const picture = await ffmpeg(['-i', upload, '-map', '0:V:0', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']).catch(() => null);
      if (!picture?.stdout.length) throw new UserError('The local server cannot decode this video. Convert it to an H.264 MP4 or a VP9 WebM.');
      return await this.keep(id, 'artwork', type, details, (file) => rename(upload, file));
    } finally {
      await rm(upload, { force: true });
    }
  }

  /** Puts a checked file in place (`place` writes it) and removes the one it replaces. */
  private keep(id: string, kind: ImageKind, type: string, details: Omit<StoredImage, 'file' | 'version'>, place: (file: string) => Promise<void>): Promise<ProjectMeta> {
    return this.serialize(id, async () => {
      const meta = await this.meta(id);
      const dir = this.dir(id);
      const previous = meta[kind] ?? null;
      const version = (previous?.version ?? 0) + 1;
      const file = `${kind}-${version}.${type}`;
      await place(join(dir, file));
      const next: ProjectMeta = { ...meta, [kind]: { file, version, ...details } };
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
