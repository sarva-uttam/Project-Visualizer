// Inspects an exported MP4 and checks it against the requirements:
// 1080x1920, H.264 (yuv420p), AAC, 30 fps, durations, stream start times,
// a flat waveform during silence, and audio/video sync (new peaks appear at
// the right end of the scrolling timeline on the same frame the exported
// audio starts sounding), and that the line runs edge to edge across the frame.
// Motion is measured in the newest part of the timeline only, because older
// speech stays visible as history while it scrolls to the left.
//
// Usage: node scripts/verify-export.ts <file.mp4> [fixture.json]
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ffmpeg, probe } from '../server/ffmpeg.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, FPS, TIMELINE_PX_PER_SECOND, waveformGeometry, type WaveformStyle } from '../src/shared/scene.ts';

export interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface VerifyOptions {
  readonly expectedDuration: number;
  /** Silent intervals (seconds) in which the waveform must be flat. */
  readonly silences: ReadonlyArray<readonly [number, number]>;
  /** Times where sound starts after silence; used for the sync check. */
  readonly onsets: readonly number[];
  readonly waveform?: WaveformStyle;
}

const FRAME = 1 / FPS;
const DIFF_THRESHOLD = 40; // grey levels; well above H.264 noise on static content
const MOVING_PX = 6;
const FLAT_PX = 3;
const AUDIO_ONSET_LEVEL = 0.01;
const SYNC_TOLERANCE_FRAMES = 2;
/** The line must be this much brighter than the background just above it, at both edges. */
const EDGE_CONTRAST = 60;
const EDGE_PROBE_PX = 4;
/** Seconds of the newest audio (at the right end of the timeline) inspected for motion. */
const RECENT_SECONDS = 0.4;

interface Band {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

function waveformBand(style: WaveformStyle): Band {
  const g = waveformGeometry(style);
  const pad = style.thickness * 4 + 4;
  const y = Math.max(0, Math.floor(g.y - g.amplitude - pad));
  const h = Math.min(CANVAS_HEIGHT - y, Math.ceil(2 * (g.amplitude + pad)));
  const x = Math.max(0, Math.floor(g.x1 - RECENT_SECONDS * TIMELINE_PX_PER_SECOND));
  const w = Math.min(CANVAS_WIDTH - x, Math.ceil(g.x1 - x + pad));
  return { x: x - (x % 2), y: y - (y % 2), w: w - (w % 2), h: h - (h % 2) };
}

/** Vertical extent (px) of pixels that differ from the reference frame. */
function motionExtent(frame: Uint8Array, reference: Uint8Array, band: Band): number {
  let top = -1;
  let bottom = -1;
  for (let row = 0; row < band.h; row++) {
    for (let col = 0; col < band.w; col++) {
      const i = row * band.w + col;
      if (Math.abs(frame[i] - reference[i]) > DIFF_THRESHOLD) {
        if (top < 0) top = row;
        bottom = row;
        break;
      }
    }
  }
  return top < 0 ? 0 : bottom - top + 1;
}

async function decodeBandFrames(file: string, band: Band): Promise<Uint8Array[]> {
  // fps=start_time=0 keeps frame n at time n/30 on the container timeline, even
  // if the video stream were to start late.
  const vf = `fps=${FPS}:start_time=0,crop=${band.w}:${band.h}:${band.x}:${band.y}`;
  const { stdout } = await ffmpeg(['-i', file, '-map', '0:v:0', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  const size = band.w * band.h;
  const frames: Uint8Array[] = [];
  for (let off = 0; off + size <= stdout.length; off += size) frames.push(new Uint8Array(stdout.buffer, stdout.byteOffset + off, size));
  return frames;
}

/** Grey levels of full-width rows around the baseline at time t (rows y-30 .. y+30). */
async function decodeRows(file: string, t: number, y: number): Promise<{ rows: Uint8Array; top: number; height: number }> {
  const top = Math.max(0, y - 30);
  const height = 60;
  const vf = `fps=${FPS}:start_time=0,select=eq(n\\,${Math.round(t * FPS)}),crop=${CANVAS_WIDTH}:${height}:0:${top}`;
  const { stdout } = await ffmpeg(['-i', file, '-map', '0:v:0', '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  return { rows: new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength), top, height };
}

/** Brightest pixel in column x near the baseline minus the background 25 px above it. */
function lineContrast(d: { rows: Uint8Array; top: number }, x: number, y: number): number {
  let line = 0;
  for (let yy = y - 3; yy <= y + 3; yy++) line = Math.max(line, d.rows[(yy - d.top) * CANVAS_WIDTH + x]);
  return line - d.rows[(y - 25 - d.top) * CANVAS_WIDTH + x];
}

async function decodeAudio(file: string): Promise<Float32Array> {
  // first_pts=0 pads any start offset with silence, so sample i is at time i/48000
  // on the container timeline (raw output would otherwise hide a delayed track).
  const { stdout } = await ffmpeg(['-i', file, '-map', '0:a:0', '-af', 'aresample=48000:first_pts=0', '-ac', '1', '-f', 'f32le', 'pipe:1']);
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength - (stdout.byteLength % 4)));
}

export async function verifyExport(file: string, opts: VerifyOptions): Promise<{ checks: Check[]; pass: boolean }> {
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail: string): void => {
    checks.push({ name, pass, detail });
  };
  const info = await probe(file);
  const video = info.streams.find((s) => s.codec_type === 'video');
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  add('has one video and one audio stream', Boolean(video && audio), `${info.streams.length} streams`);
  if (!video || !audio) return { checks, pass: false };

  add('resolution 1080x1920', video.width === 1080 && video.height === 1920, `${video.width}x${video.height}`);
  add('video codec H.264 (yuv420p)', video.codec_name === 'h264' && video.pix_fmt === 'yuv420p', `${video.codec_name} ${video.profile ?? ''} ${video.pix_fmt}`);
  add('audio codec AAC', audio.codec_name === 'aac', `${audio.codec_name} ${audio.sample_rate} Hz, ${audio.channels} ch`);
  add('frame rate 30 fps', video.r_frame_rate === '30/1' && video.avg_frame_rate === '30/1', `r=${video.r_frame_rate} avg=${video.avg_frame_rate}`);
  const vDur = Number(video.duration);
  const aDur = Number(audio.duration);
  add('video duration matches recording', Math.abs(vDur - opts.expectedDuration) <= FRAME + 1e-3, `video ${vDur.toFixed(3)} s vs recording ${opts.expectedDuration.toFixed(3)} s`);
  add('audio duration matches recording', Math.abs(aDur - opts.expectedDuration) <= FRAME, `audio ${aDur.toFixed(3)} s`);
  add('audio and video durations within 1 frame', Math.abs(vDur - aDur) <= FRAME + 1e-3, `difference ${(Math.abs(vDur - aDur) * 1000).toFixed(1)} ms`);
  add('both streams start at 0', Math.abs(Number(video.start_time)) < 1e-3 && Math.abs(Number(audio.start_time)) < 1e-3, `video ${video.start_time}, audio ${audio.start_time}`);

  const band = waveformBand(opts.waveform ?? DEFAULT_SCENE.waveform);
  const frames = await decodeBandFrames(file, band);
  add('decoded frame count = duration x 30', Math.abs(frames.length - Math.round(opts.expectedDuration * FPS)) <= 1, `${frames.length} frames`);
  const reference = frames[0];
  const extents = frames.map((f) => motionExtent(f, reference, band));

  for (const [a, b] of opts.silences) {
    // Allow the release (~0.6 s) plus the inspected strip to fill with silent audio.
    const from = Math.min(Math.ceil((a + 0.7 + RECENT_SECONDS) * FPS), Math.floor(b * FPS) - 1);
    const to = Math.floor(b * FPS) - 1;
    const worst = Math.max(0, ...extents.slice(from, to + 1));
    add(`waveform flat during silence ${a.toFixed(2)}–${b.toFixed(2)} s`, worst <= FLAT_PX, `max movement ${worst}px over frames ${from}–${to}`);
  }
  const style = opts.waveform ?? DEFAULT_SCENE.waveform;
  const lineY = Math.round(waveformGeometry(style).y);
  const quietT = opts.silences.length ? (opts.silences[0][0] + opts.silences[0][1]) / 2 + 0.35 : 0;
  const rows = await decodeRows(file, quietT, lineY);
  const left = Math.min(...Array.from({ length: EDGE_PROBE_PX }, (_v, x) => lineContrast(rows, x, lineY)));
  const right = Math.min(...Array.from({ length: EDGE_PROBE_PX }, (_v, i) => lineContrast(rows, CANVAS_WIDTH - 1 - i, lineY)));
  add('waveform line runs edge to edge', left >= EDGE_CONTRAST && right >= EDGE_CONTRAST, `contrast at left edge ${left}, right edge ${right} (frame at ${quietT.toFixed(2)} s)`);

  const speaking = extents.filter((e) => e >= MOVING_PX).length;
  add('waveform moves during speech', speaking > frames.length * 0.3, `${speaking} of ${frames.length} frames show movement`);

  const samples = await decodeAudio(file);
  for (const onset of opts.onsets) {
    const searchFrom = onset - 0.3;
    let audioOnset = NaN;
    for (let i = Math.round(searchFrom * 48000); i < samples.length; i++) {
      if (Math.abs(samples[i]) > AUDIO_ONSET_LEVEL) {
        audioOnset = i / 48000;
        break;
      }
    }
    let videoOnset = NaN;
    for (let n = Math.ceil(searchFrom * FPS); n < extents.length; n++) {
      if (extents[n] >= MOVING_PX) {
        videoOnset = n / FPS;
        break;
      }
    }
    const offsetFrames = (videoOnset - audioOnset) * FPS;
    add(
      `A/V sync at speech onset ≈${onset.toFixed(2)} s`,
      Number.isFinite(offsetFrames) && Math.abs(offsetFrames) <= SYNC_TOLERANCE_FRAMES,
      `audio starts ${audioOnset.toFixed(3)} s, waveform moves ${videoOnset.toFixed(3)} s (${offsetFrames.toFixed(1)} frames)`,
    );
  }
  return { checks, pass: checks.every((c) => c.pass) };
}

interface FixtureMeta {
  duration: number;
  turns: Array<{ start: number; end: number }>;
  pause: { start: number; end: number };
}

export function optionsFromFixture(meta: FixtureMeta): VerifyOptions {
  const firstStart = Math.min(...meta.turns.map((t) => t.start));
  const lastEnd = Math.max(...meta.turns.map((t) => t.end));
  return {
    expectedDuration: meta.duration,
    silences: [
      [meta.pause.start, meta.pause.end],
      [lastEnd, meta.duration],
    ],
    onsets: [firstStart, meta.pause.end],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, fixture = 'fixtures/conversation.json'] = process.argv.slice(2);
  if (!file) {
    process.stderr.write('Usage: node scripts/verify-export.ts <file.mp4> [fixture.json]\n');
    process.exit(2);
  }
  const meta = JSON.parse(readFileSync(fixture, 'utf8')) as FixtureMeta;
  verifyExport(file, optionsFromFixture(meta))
    .then(({ checks, pass }) => {
      for (const c of checks) process.stdout.write(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name} — ${c.detail}\n`);
      process.stdout.write(pass ? '\nAll checks passed.\n' : '\nSome checks FAILED.\n');
      process.exit(pass ? 0 : 1);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
