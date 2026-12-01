// Locates the bundled FFmpeg/ffprobe binaries and runs them as child processes.
// Override with FFMPEG_PATH / FFPROBE_PATH to use a system install instead.
import { spawn } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

export const FFMPEG_PATH: string = process.env.FFMPEG_PATH || (ffmpegStatic as unknown as string);
export const FFPROBE_PATH: string = process.env.FFPROBE_PATH || ffprobeStatic.path;

const STDERR_TAIL_CHARS = 4000;

export interface RunResult {
  readonly stdout: Buffer;
  readonly stderr: string;
}

/** Longest a single ffmpeg/ffprobe call may run before it is killed. */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** Runs a binary to completion, optionally feeding stdin. Rejects with the stderr tail on failure. */
export function runBinary(bin: string, args: readonly string[], stdin?: Uint8Array, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString()).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${bin.split('/').pop()} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`));
      else if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else reject(new Error(`${bin.split('/').pop()} exited with code ${code}: ${err.trim().split('\n').slice(-4).join(' | ')}`));
    });
    child.stdin.on('error', () => {
      /* reported through close/exit code */
    });
    if (stdin) child.stdin.end(Buffer.from(stdin.buffer, stdin.byteOffset, stdin.byteLength));
    else child.stdin.end();
  });
}

export function ffmpeg(args: readonly string[], stdin?: Uint8Array): Promise<RunResult> {
  return runBinary(FFMPEG_PATH, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], stdin);
}

export interface ProbeStream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
  start_time?: string;
  nb_frames?: string;
  profile?: string;
}

export interface ProbeResult {
  streams: ProbeStream[];
  format: { duration?: string; format_name?: string; bit_rate?: string };
}

export async function probe(file: string): Promise<ProbeResult> {
  const { stdout } = await runBinary(FFPROBE_PATH, [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file,
  ]);
  return JSON.parse(stdout.toString()) as ProbeResult;
}

/** Interleaves planar channels into a little-endian f32 byte buffer for ffmpeg stdin. */
export function interleaveF32(channels: readonly Float32Array[], start = 0, end = channels[0].length): Uint8Array {
  const count = channels.length;
  const frames = end - start;
  const out = new Float32Array(frames * count);
  for (let i = 0; i < frames; i++) for (let c = 0; c < count; c++) out[i * count + c] = channels[c][start + i];
  return new Uint8Array(out.buffer);
}

export function deinterleaveF32(bytes: Buffer, channelCount: number): Float32Array[] {
  const aligned = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength - (bytes.byteLength % 4)));
  const frames = Math.floor(aligned.length / channelCount);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) for (let c = 0; c < channelCount; c++) channels[c][i] = aligned[i * channelCount + c];
  return channels;
}
