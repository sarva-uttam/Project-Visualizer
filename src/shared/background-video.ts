// Reads what both exporters and the preview need to know about a background
// video. It starts with the project, runs at its normal speed and starts over
// after a whole number of output frames, so every repeat is identical and
// preview and export always pick the same picture. Only the picture track is
// opened; the video's own sound is never read.
import { Input, MP4, WEBM, type InputVideoTrack, type Source } from 'mediabunny';
import { FPS } from './scene.ts';

/** Containers store rounded times (WebM: whole milliseconds), so a frame may start this much late (seconds). */
export const TIMESTAMP_SLACK = 0.002;

export interface VideoDetails {
  /** Size as displayed, after rotation. */
  readonly width: number;
  readonly height: number;
  /** Output frames (30 per second) until the video starts over. */
  readonly frames: number;
}

export interface OpenedVideo {
  readonly input: Input;
  readonly track: InputVideoTrack;
  /** Time of the first picture inside the file (seconds). */
  readonly start: number;
  readonly details: VideoDetails;
}

/** Throws with a message for the user if the file holds no usable picture. */
export async function openVideo(source: Source): Promise<OpenedVideo> {
  const input = new Input({ formats: [MP4, WEBM], source });
  try {
    const [track] = await input.getVideoTracks().catch(() => {
      throw new Error('This video could not be read. It may be damaged; try exporting it again as MP4 or WebM.');
    });
    if (!track) throw new Error('There is no picture in this video file. Choose another MP4 or WebM.');
    const [width, height, first, end] = await Promise.all([track.getDisplayWidth(), track.getDisplayHeight(), track.getFirstTimestamp(), track.computeDuration()]);
    const start = Math.max(0, first);
    if (!(width > 0 && height > 0 && end > start)) throw new Error('This video is empty. Choose another MP4 or WebM.');
    return { input, track, start, details: { width, height, frames: Math.max(1, Math.round((end - start) * FPS)) } };
  } catch (err) {
    input.dispose();
    throw err;
  }
}
