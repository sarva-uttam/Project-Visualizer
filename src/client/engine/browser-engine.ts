// Engine for the GitHub Pages build: everything happens in this browser tab.
// The browser decodes the recording (decodeAudioData only exists on the page)
// and the audio worker writes the MP4.
import type { Engine, EngineProject, ExportHandle, ExportUpdate } from './types.ts';
import type { ExportContent, HardwareAcceleration } from './messages.ts';
import type { AudioClient } from './audio-client.ts';
import type { ExportJob, ImageKind, ProjectInfo } from '../api.ts';
import type { VideoDetails } from '../../shared/background-video.ts';
import { editedLength } from '../../shared/edits.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS } from '../../shared/scene.ts';
import { decodeFailure, exportFileName, isAudioName, isProtected, m4aCodec, sanitizeFilename, wrongAudioType } from '../../shared/files.ts';
import { lengthAtSpeed } from '../../shared/speed.ts';
import { pcmFromFloat } from '../../shared/wav.ts';
import { AUDIO_BITRATE, VIDEO_BITRATE } from './encoding.ts';

const SAMPLE_RATE = 48000;
/** Audio is held in memory; see README "Limitations". */
const MAX_DURATION_SECONDS = 20 * 60;
const MAX_AUDIO_BYTES = 200 * 1024 * 1024;
const MAX_OPEN_URLS = 6;

const UNSUPPORTED =
  'This browser cannot create the MP4 (H.264 video with AAC audio) on this device. Use a current Chrome or Edge on Windows or macOS, or run the local version of the app (see README).';

export class BrowserEngine implements Engine {
  readonly kind = 'browser' as const;
  readonly privacyNote = 'Everything happens in this browser tab. Your recording, artwork and video never leave this device.';
  private readonly audio: AudioClient;
  private info: ProjectInfo | null = null;
  private images: Readonly<Record<ImageKind, Blob | null>> = { artwork: null, trademark: null };
  private readonly urls: string[] = [];
  private hardware: HardwareAcceleration | null = null;

  constructor(audio: AudioClient) {
    this.audio = audio;
  }

  /** Keeps the last few object URLs alive (the page may still be using them) and frees older ones. */
  private track(url: string): string {
    this.urls.push(url);
    while (this.urls.length > MAX_OPEN_URLS) URL.revokeObjectURL(this.urls.shift()!);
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
    if (!isAudioName(file.name)) throw new Error(wrongAudioType(file.name));
    if (file.size === 0) throw new Error('The selected file is empty.');
    if (file.size > MAX_AUDIO_BYTES) throw new Error(`This file is larger than ${MAX_AUDIO_BYTES / 1024 / 1024} MB, the limit for the browser version.`);
    const decoded = await decode(file);
    if (decoded.duration > MAX_DURATION_SECONDS) {
      throw new Error(
        `This recording is ${Math.round(decoded.duration / 60)} minutes long. The browser version handles up to ${MAX_DURATION_SECONDS / 60} minutes; trim it first or use the local version.`,
      );
    }
    if (decoded.duration < 0.5) throw new Error('The recording is too short (under half a second).');
    const source = pcmFromFloat(Array.from({ length: decoded.numberOfChannels }, (_v, c) => decoded.getChannelData(c)), SAMPLE_RATE);
    this.images = { artwork: null, trademark: null };
    this.info = {
      id: crypto.randomUUID(),
      filename: sanitizeFilename(file.name),
      duration: decoded.length / SAMPLE_RATE,
      sampleRate: SAMPLE_RATE,
      channels: source.channels.length,
      artwork: null,
      trademark: null,
    };
    return { info: this.info, source };
  }

  async setImage(kind: ImageKind, file: File): Promise<{ info: ProjectInfo; url: string }> {
    if (!this.info) throw new Error('Import a recording first.');
    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) throw new Error('This image could not be read. Try exporting it again as JPG or PNG.');
    const { width, height } = bitmap;
    bitmap.close();
    this.images = { ...this.images, [kind]: file };
    this.info = { ...this.info, [kind]: { version: (this.info[kind]?.version ?? 0) + 1, width, height } };
    return { info: this.info, url: this.track(URL.createObjectURL(file)) };
  }

  async setVideo(file: File, details: VideoDetails): Promise<ProjectInfo> {
    if (!this.info) throw new Error('Import a recording first.');
    this.images = { ...this.images, artwork: file };
    this.info = { ...this.info, artwork: { version: (this.info.artwork?.version ?? 0) + 1, ...details } };
    return this.info;
  }

  async clearImage(kind: ImageKind): Promise<ProjectInfo> {
    if (!this.info) throw new Error('Import a recording first.');
    this.images = { ...this.images, [kind]: null };
    this.info = { ...this.info, [kind]: null };
    return this.info;
  }

  async startExport(content: ExportContent, onUpdate: (u: ExportUpdate) => void): Promise<ExportHandle> {
    if (!this.info) throw new Error('Import a recording first.');
    const problem = await this.exportSupport();
    if (problem) throw new Error(problem);
    const totalFrames = Math.ceil((lengthAtSpeed(editedLength(content.clips), content.speed.rate) / SAMPLE_RATE) * FPS);
    let job: ExportJob = { id: crypto.randomUUID(), status: 'running', framesDone: 0, totalFrames, error: null, downloadName: exportFileName(this.info.filename) };
    const emit = (patch: Partial<ExportJob>, downloadUrl: string | null = null): void => {
      job = { ...job, ...patch };
      onUpdate({ ...job, downloadUrl });
    };
    const { artwork, trademark } = this.images;
    const isVideo = Boolean(this.info.artwork?.frames);
    const request = {
      ...content,
      artwork: artwork && !isVideo ? await createImageBitmap(artwork) : null,
      video: isVideo ? artwork : null,
      trademark: trademark ? await createImageBitmap(trademark) : null,
      hardwareAcceleration: this.hardware ?? 'no-preference',
    };
    emit({});
    const cancel = this.audio.export(request, {
      progress: (done, total) => emit({ framesDone: done, status: done >= total ? 'encoding' : 'running' }),
      finish: (result) => {
        if (result.type === 'export-done') emit({ status: 'done', framesDone: totalFrames }, this.track(URL.createObjectURL(new Blob([result.mp4], { type: 'video/mp4' }))));
        else emit(result.cancelled ? { status: 'cancelled' } : { status: 'failed', error: result.error });
      },
    });
    return { cancel: async () => cancel() };
  }
}

async function decode(file: File): Promise<AudioBuffer> {
  const bytes = await file.arrayBuffer();
  const codec = m4aCodec(new Uint8Array(bytes)); // read first: decoding empties the buffer
  try {
    if (isProtected(codec)) throw new Error('protected');
    return await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(bytes);
  } catch {
    throw new Error(decodeFailure(file.name, codec, 'this browser'));
  }
}

/**
 * Prefer the browser's software H.264 encoder: on Windows Chrome/Edge it gave
 * standard-range colour and no blurry first second in testing, while the
 * hardware encoder did not. Falls back to whatever the browser offers.
 */
async function chooseVideoEncoder(): Promise<HardwareAcceleration | null> {
  const base = { codec: 'avc1.640028', width: CANVAS_WIDTH, height: CANVAS_HEIGHT, bitrate: VIDEO_BITRATE, framerate: FPS };
  for (const hardwareAcceleration of ['prefer-software', 'no-preference'] as const) {
    const r = await VideoEncoder.isConfigSupported({ ...base, hardwareAcceleration }).catch(() => null);
    if (r?.supported) return hardwareAcceleration;
  }
  return null;
}
