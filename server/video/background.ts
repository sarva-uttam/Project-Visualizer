// Background video for the local export: FFmpeg decodes the picture (never the
// sound), cut to the part that is visible, one raw RGBA picture per output
// frame. When the video ends it is decoded again from the start.
import { spawn, type ChildProcess } from 'node:child_process';
import { FilePathSource } from 'mediabunny';
import { TIMESTAMP_SLACK, openVideo, type VideoDetails } from '../../src/shared/background-video.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, FPS, artworkRect, type ArtworkFraming, type Rect } from '../../src/shared/scene.ts';
import { FFMPEG_PATH } from '../ffmpeg.ts';

const STDERR_TAIL_CHARS = 2000;
/** Without colour information, browsers read videos from this height up as HD colour (BT.709). */
const HD_HEIGHT = 720;

export interface BackgroundPlan {
  /** Output frames until the video starts over. */
  readonly frames: number;
  /** Size of the pictures FFmpeg delivers. */
  readonly width: number;
  readonly height: number;
  /** Where each picture goes on the canvas. */
  readonly target: Rect;
  readonly filter: string;
}

export async function readVideoDetails(file: string): Promise<VideoDetails> {
  const { input, details } = await openVideo(new FilePathSource(file));
  input.dispose();
  return details;
}

/** Works out the visible part, so a large video is not copied around in full. */
export async function planBackground(file: string, framing: ArtworkFraming): Promise<BackgroundPlan> {
  const { input, track, details } = await openVideo(new FilePathSource(file));
  const { matrix } = await track.getColorSpace().finally(() => input.dispose());
  const full = artworkRect(details.width, details.height, framing);
  const scale = full.width / details.width;
  // Even corners keep the colour planes of 4:2:0 video aligned.
  const x = Math.floor(-full.x / scale / 2) * 2;
  const y = Math.floor(-full.y / scale / 2) * 2;
  const w = Math.min(details.width - x, Math.ceil(((CANVAS_WIDTH - full.x) / scale - x) / 2) * 2);
  const h = Math.min(details.height - y, Math.ceil(((CANVAS_HEIGHT - full.y) / scale - y) / 2) * 2);
  const shrink = Math.min(1, scale);
  const [width, height] = [Math.max(1, Math.round(w * shrink)), Math.max(1, Math.round(h * shrink))];
  const colours = !matrix && details.height >= HD_HEIGHT ? ':in_color_matrix=bt709' : '';
  const filter = [
    // Same rule as the browser: show the last picture that has started by frame n / 30.
    `settb=AVTB,setpts=PTS-STARTPTS-${Math.round(TIMESTAMP_SLACK * 1e6)},fps=${FPS}:round=up:start_time=0`,
    `scale=${details.width}:${details.height},setsar=1`,
    `crop=${w}:${h}:${x}:${y}:exact=1`,
    `scale=${width}:${height}:flags=bicubic+accurate_rnd+full_chroma_int${colours},format=rgba`,
    'tpad=stop=-1:stop_mode=clone',
  ].join(',');
  return { frames: details.frames, width, height, target: { x: full.x + x * scale, y: full.y + y * scale, width: w * scale, height: h * scale }, filter };
}

/** One picture per output frame, without end. Ending the iteration stops FFmpeg. */
export async function* backgroundFrames(file: string, plan: BackgroundPlan): AsyncGenerator<Buffer, void> {
  for (;;) yield* decodeOnce(file, plan);
}

async function* decodeOnce(file: string, plan: BackgroundPlan): AsyncGenerator<Buffer, void> {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-map', '0:V:0', '-an', '-sn', '-dn', '-vf', plan.filter, '-frames:v', String(plan.frames), '-f', 'rawvideo', 'pipe:1'];
  const child = spawn(FFMPEG_PATH, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = watch(child);
  const size = plan.width * plan.height * 4;
  let picture = Buffer.allocUnsafe(size);
  let filled = 0;
  let count = 0;
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; ) {
        const copied = chunk.copy(picture, filled, at);
        at += copied;
        filled += copied;
        if (filled < size) continue;
        count++;
        yield picture;
        picture = Buffer.allocUnsafe(size);
        filled = 0;
      }
    }
    if (count < plan.frames) throw new Error(`The background video could not be decoded: ${(await ended) || 'FFmpeg stopped early'}`);
  } finally {
    child.kill('SIGKILL');
  }
}

/** Resolves with FFmpeg's error output once it has ended. */
function watch(child: ChildProcess): Promise<string> {
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-STDERR_TAIL_CHARS);
  });
  return new Promise((resolve) => {
    child.on('error', (err) => resolve(err.message));
    child.on('close', () => resolve(stderr.trim().split('\n').slice(-2).join(' | ')));
  });
}
