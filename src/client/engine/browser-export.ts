// In-browser MP4 export (runs inside the worker). Frames are drawn with the
// same shared code as the preview and encoded by the browser's own WebCodecs
// H.264 and AAC encoders; Mediabunny (MPL-2.0) writes the MP4 container.
// No encoder is bundled with the app.
import { AudioSample, AudioSampleSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, Quality } from 'mediabunny';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS, artworkRect, type SceneSettings } from '../../shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../../shared/draw.ts';
import type { VisualData } from '../../shared/visual.ts';
import { INT16_SCALE, type Pcm16 } from '../../shared/wav.ts';
import { BackgroundVideo } from './background-video.ts';
import type { HardwareAcceleration } from './messages.ts';
import { AUDIO_BITRATE, VIDEO_BITRATE } from './encoding.ts';

/** Constant quantizer for encoders that support it (avoids a blurry start); else bitrate is used. */
const VIDEO_QUANTIZER = 22;
const KEYFRAME_SECONDS = 2;
const AUDIO_CHUNK_SECONDS = 1;
const PROGRESS_EVERY_FRAMES = 15;

export class ExportCancelled extends Error {
  constructor() {
    super('Export cancelled');
  }
}

export interface BrowserExportInput {
  readonly audio: Pcm16;
  readonly visual: VisualData;
  readonly scene: SceneSettings;
  readonly artwork: ImageBitmap | null;
  /** Background video file, shown instead of `artwork`. Only its picture is read, never its sound. */
  readonly video: Blob | null;
  readonly trademark: ImageBitmap | null;
  readonly hardwareAcceleration: HardwareAcceleration;
  readonly onProgress: (framesDone: number, totalFrames: number) => void;
  readonly isCancelled: () => boolean;
}

export async function exportMp4(input: BrowserExportInput): Promise<ArrayBuffer> {
  const background = input.video && input.scene.background === 'artwork' ? await BackgroundVideo.open(input.video) : null;
  try {
    return await writeMp4(input, background);
  } finally {
    background?.close();
  }
}

async function writeMp4(input: BrowserExportInput, background: BackgroundVideo | null): Promise<ArrayBuffer> {
  const { channels, sampleRate } = input.audio;
  const length = channels[0].length;
  const totalFrames = Math.ceil((length / sampleRate) * FPS);

  const base = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  drawBase(base.getContext('2d') as unknown as DrawContext<ImageBitmap>, input.scene, input.artwork, input.trademark, background !== null);
  const canvas = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const canvasCtx = canvas.getContext('2d')!;
  const ctx = canvasCtx as unknown as DrawContext<OffscreenCanvas>;
  const pictures = background?.frames(0);
  const at = background && artworkRect(background.details.width, background.details.height, input.scene.framing);

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const video = new CanvasSource(canvas, {
    codec: 'avc',
    quality: new Quality({ bitrate: VIDEO_BITRATE, quantizer: VIDEO_QUANTIZER }),
    keyFrameInterval: KEYFRAME_SECONDS,
    hardwareAcceleration: input.hardwareAcceleration,
  });
  const audio = new AudioSampleSource({ codec: 'aac', bitrate: AUDIO_BITRATE });
  output.addVideoTrack(video, { frameRate: FPS });
  output.addAudioTrack(audio);
  await output.start();

  try {
    const chunk = Math.round(AUDIO_CHUNK_SECONDS * sampleRate);
    let audioPos = 0;
    for (let n = 0; n < totalFrames; n++) {
      if (input.isCancelled()) throw new ExportCancelled();
      const t = n / FPS;
      // Keep audio about one second ahead of video so the muxer can interleave.
      while (audioPos < length && audioPos / sampleRate <= t + AUDIO_CHUNK_SECONDS) {
        const len = Math.min(chunk, length - audioPos);
        const planar = new Float32Array(len * channels.length);
        channels.forEach((c, k) => {
          for (let i = 0; i < len; i++) planar[k * len + i] = c[audioPos + i] / INT16_SCALE;
        });
        const sample = new AudioSample({ data: planar, format: 'f32-planar', numberOfChannels: channels.length, sampleRate, timestamp: audioPos / sampleRate });
        await audio.add(sample);
        sample.close();
        audioPos += len;
      }
      const picture = (await pictures?.next())?.value;
      composeFrame(ctx, base, input.scene, input.visual, t, picture && at ? () => picture.draw(canvasCtx, at.x, at.y, at.width, at.height) : null);
      picture?.close();
      await video.add(t, 1 / FPS);
      if (n % PROGRESS_EVERY_FRAMES === 0) input.onProgress(n, totalFrames);
    }
    await output.finalize();
  } catch (err) {
    await output.cancel().catch(() => undefined);
    throw err;
  } finally {
    await pictures?.return().catch(() => undefined);
  }
  input.onProgress(totalFrames, totalFrames);
  const buffer = (output.target as BufferTarget).buffer;
  if (!buffer) throw new Error('The MP4 could not be assembled.');
  return buffer;
}
