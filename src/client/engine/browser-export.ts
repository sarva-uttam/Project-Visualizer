// In-browser MP4 export (runs inside the worker). Frames are drawn with the
// same shared code as the preview and encoded by the browser's own WebCodecs
// H.264 and AAC encoders; Mediabunny (MPL-2.0) writes the MP4 container.
// No encoder is bundled with the app.
import { AudioSample, AudioSampleSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, Quality } from 'mediabunny';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS, type SceneSettings } from '../../shared/scene.ts';
import { composeFrame, drawBase, type DrawContext } from '../../shared/draw.ts';
import type { VisualData } from '../../shared/visual.ts';

export const VIDEO_BITRATE = 8_000_000;
export const AUDIO_BITRATE = 192_000;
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
  readonly channels: readonly Float32Array[];
  readonly sampleRate: number;
  readonly visual: VisualData;
  readonly scene: SceneSettings;
  readonly artwork: ImageBitmap | null;
  readonly trademark: ImageBitmap | null;
  readonly hardwareAcceleration: 'prefer-software' | 'no-preference';
  readonly onProgress: (framesDone: number, totalFrames: number) => void;
  readonly isCancelled: () => boolean;
}

export async function exportMp4(input: BrowserExportInput): Promise<ArrayBuffer> {
  const { channels, sampleRate } = input;
  const length = channels[0].length;
  const totalFrames = Math.ceil((length / sampleRate) * FPS);

  const base = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  drawBase(base.getContext('2d') as unknown as DrawContext<ImageBitmap>, input.scene, input.artwork, input.trademark);
  const canvas = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext('2d') as unknown as DrawContext<OffscreenCanvas>;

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
        channels.forEach((c, i) => planar.set(c.subarray(audioPos, audioPos + len), i * len));
        const sample = new AudioSample({ data: planar, format: 'f32-planar', numberOfChannels: channels.length, sampleRate, timestamp: audioPos / sampleRate });
        await audio.add(sample);
        sample.close();
        audioPos += len;
      }
      composeFrame(ctx, base, input.scene, input.visual, t);
      await video.add(t, 1 / FPS);
      if (n % PROGRESS_EVERY_FRAMES === 0) input.onProgress(n, totalFrames);
    }
    await output.finalize();
  } catch (err) {
    await output.cancel().catch(() => undefined);
    throw err;
  }
  input.onProgress(totalFrames, totalFrames);
  const buffer = (output.target as BufferTarget).buffer;
  if (!buffer) throw new Error('The MP4 could not be assembled.');
  return buffer;
}
