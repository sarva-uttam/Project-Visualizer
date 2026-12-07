// Decodes a background video with the browser's own decoder (WebCodecs), for
// the preview and for the in-browser export.
import { BlobSource, VideoSampleSink, type VideoSample } from 'mediabunny';
import { TIMESTAMP_SLACK, openVideo, type OpenedVideo, type VideoDetails } from '../../shared/background-video.ts';
import { FPS } from '../../shared/scene.ts';

export type { VideoSample };

const CODEC_LABELS: Readonly<Record<string, string>> = { avc: 'H.264 ', hevc: 'HEVC (H.265) ', vp8: 'VP8 ', vp9: 'VP9 ', av1: 'AV1 ' };

export class BackgroundVideo {
  private readonly video: OpenedVideo;

  private constructor(video: OpenedVideo) {
    this.video = video;
  }

  /** Opens the video and decodes its first picture, so an unsupported file is refused right away. */
  static async open(file: Blob): Promise<BackgroundVideo> {
    const opened = new BackgroundVideo(await openVideo(new BlobSource(file)));
    try {
      if (!(await opened.canDecode())) {
        const codec = CODEC_LABELS[(await opened.video.track.getCodec()) ?? ''] ?? '';
        throw new Error(`This browser cannot decode the ${codec}video in this file. Convert it to an H.264 MP4 or a VP9 WebM, or try current Chrome or Edge.`);
      }
      return opened;
    } catch (err) {
      opened.close();
      throw err;
    }
  }

  private async canDecode(): Promise<boolean> {
    if (typeof VideoDecoder === 'undefined' || !(await this.video.track.canDecode())) return false;
    const frames = this.frames(0);
    const first = await frames.next().catch(() => null);
    first?.value?.close();
    await frames.return().catch(() => undefined);
    return Boolean(first?.value);
  }

  get details(): VideoDetails {
    return this.video.details;
  }

  /** The picture for output frame `from`, `from` + 1, … without end. Close each one after use. */
  async *frames(from: number): AsyncGenerator<VideoSample, void> {
    const { track, start, details } = this.video;
    function* times(): Generator<number> {
      for (let n = from; ; n++) yield start + (n % details.frames) / FPS + TIMESTAMP_SLACK;
    }
    for await (const sample of new VideoSampleSink(track).samplesAtTimestamps(times())) {
      if (!sample) throw new Error('Part of the background video could not be decoded.');
      yield sample;
    }
  }

  close(): void {
    this.video.input.dispose();
  }
}
