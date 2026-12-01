// Preview-to-export matching: compares browser preview snapshots (PNG, drawn
// by the real Preview class at time n/30) with frame n decoded from the MP4.
//
// Usage: node scripts/compare-preview-export.ts <file.mp4> <snapshot-prefix> <frame> [frame...]
//   where snapshots are named <snapshot-prefix>-<frame>.png
//
// Passes when every snapshot matches its own frame closely (H.264 noise only)
// AND its waveform band clearly differs from a different frame (control), so
// a "match" can't come from static content alone.
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { ffmpeg } from '../server/ffmpeg.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, waveformGeometry } from '../src/shared/scene.ts';

const FULL_MEAN_MAX = 3; // grey levels, whole frame
const BAND_MEAN_MAX = 4; // grey levels, waveform band
const CONTROL_MIN_RATIO = 2; // a different frame must differ at least 2x more in the band

export interface FrameComparison {
  readonly frame: number;
  readonly fullMean: number;
  readonly bandMean: number;
  readonly controlBandMean: number;
  readonly pass: boolean;
}

async function snapshotRgb(file: string): Promise<Uint8Array> {
  const img = await loadImage(readFileSync(file));
  const canvas = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
  const rgba = ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data;
  const rgb = new Uint8Array(CANVAS_WIDTH * CANVAS_HEIGHT * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return rgb;
}

async function videoFrameRgb(file: string, frame: number): Promise<Uint8Array> {
  const { stdout } = await ffmpeg(['-i', file, '-vf', `select=eq(n\\,${frame})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength);
}

function meanDiff(a: Uint8Array, b: Uint8Array, rect = { x: 0, y: 0, w: CANVAS_WIDTH, h: CANVAS_HEIGHT }): number {
  let sum = 0;
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const i = (y * CANVAS_WIDTH + x) * 3;
      sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    }
  }
  return sum / (rect.w * rect.h * 3);
}

/** Whole-frame mean difference (grey levels) between one preview snapshot and one decoded MP4 frame. */
export async function compareSnapshotToFrame(mp4: string, png: string, frame: number): Promise<number> {
  return meanDiff(await snapshotRgb(png), await videoFrameRgb(mp4, frame));
}

export async function comparePreviewToExport(mp4: string, prefix: string, frames: readonly number[]): Promise<FrameComparison[]> {
  const g = waveformGeometry(DEFAULT_SCENE.waveform);
  const pad = 40;
  const band = { x: Math.floor(g.x0 - pad), y: Math.floor(g.y - g.amplitude - pad), w: Math.ceil(g.x1 - g.x0 + 2 * pad), h: Math.ceil(2 * (g.amplitude + pad)) };
  const decoded = new Map<number, Uint8Array>();
  for (const f of frames) decoded.set(f, await videoFrameRgb(mp4, f));
  const results: FrameComparison[] = [];
  for (const [i, f] of frames.entries()) {
    const snap = await snapshotRgb(`${prefix}-${f}.png`);
    const other = decoded.get(frames[(i + 1) % frames.length])!;
    const fullMean = meanDiff(snap, decoded.get(f)!);
    const bandMean = meanDiff(snap, decoded.get(f)!, band);
    const controlBandMean = meanDiff(snap, other, band);
    results.push({
      frame: f,
      fullMean,
      bandMean,
      controlBandMean,
      pass: fullMean <= FULL_MEAN_MAX && bandMean <= BAND_MEAN_MAX && controlBandMean >= CONTROL_MIN_RATIO * Math.max(bandMean, 0.5),
    });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mp4, prefix, ...frameArgs] = process.argv.slice(2);
  if (!mp4 || !prefix || frameArgs.length < 2) {
    process.stderr.write('Usage: node scripts/compare-preview-export.ts <file.mp4> <snapshot-prefix> <frame> <frame> [...]\n');
    process.exit(2);
  }
  comparePreviewToExport(mp4, prefix, frameArgs.map(Number))
    .then((rows) => {
      for (const r of rows) {
        process.stdout.write(
          `${r.pass ? 'PASS' : 'FAIL'}  frame ${r.frame}: whole-frame diff ${r.fullMean.toFixed(2)}, waveform-band diff ${r.bandMean.toFixed(2)} (vs other frame ${r.controlBandMean.toFixed(2)})\n`,
        );
      }
      const ok = rows.every((r) => r.pass);
      process.stdout.write(ok ? '\nPreview matches export.\n' : '\nPreview does NOT match export.\n');
      process.exit(ok ? 0 : 1);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
