// End-to-end check of the local export path with the new scene features:
// exports the fixture twice (with and without the text overlay + trademark)
// through the real HTTP API, runs the full MP4 checks on the first one, and
// verifies that the only pixels that differ are inside the expected text box
// (top left) and trademark box (bottom right), and that the trademark's
// transparent area stays transparent. Also checks the trademark opacity
// (default 85%, and 100%) and the Green Screen bottom vignette (dark green at
// the bottom, untouched at the waveform, uniform green at 0%).
// Results go to test-results/overlays/.
//
// Usage: node scripts/verify-overlays.ts
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { createApp } from '../server/main.ts';
import { ffmpeg } from '../server/ffmpeg.ts';
import { registerOverlayFont } from '../server/fonts.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, FPS, waveformGeometry, type Rect, type SceneSettings } from '../src/shared/scene.ts';
import { vignetteTop } from '../src/shared/draw.ts';
import { layoutOverlayText, overlayFont, trademarkRect } from '../src/shared/overlay.ts';
import { optionsFromFixture, verifyExport } from './verify-export.ts';

export const OVERLAY_TEXT = 'Tomorrow’s Diplomacy\nEpisode 42 — a deliberately long second line that must wrap inside the canvas';
const OUT = 'test-results/overlays';
const DIFF_LEVEL = 40; // per-channel difference that counts as "changed" (well above H.264 noise)
const BOX_SLACK = 24; // px: glyph shadows and encoder ringing around the boxes
const MARK_W = 400;
const MARK_H = 200;

function artworkPng(): Buffer {
  const c = createCanvas(1600, 1200);
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 1600, 1200);
  grad.addColorStop(0, '#1E3A5F');
  grad.addColorStop(1, '#5F1E4A');
  g.fillStyle = grad;
  g.fillRect(0, 0, 1600, 1200);
  return c.toBuffer('image/png');
}

/** Red disc and yellow block on a transparent background, as PNG or WebP. */
export function trademarkImage(format: 'png' | 'webp' = 'png'): Buffer {
  const c = createCanvas(MARK_W, MARK_H);
  const g = c.getContext('2d');
  g.fillStyle = '#FF2D55';
  g.beginPath();
  g.arc(100, 100, 90, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#FFD60A';
  g.fillRect(220, 40, 160, 120);
  return format === 'png' ? c.toBuffer('image/png') : c.toBuffer('image/webp', 100);
}

async function frameRgb(file: string, n: number): Promise<Uint8Array> {
  const { stdout } = await ffmpeg(['-i', file, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return new Uint8Array(stdout.buffer, stdout.byteOffset, stdout.byteLength);
}

function savePng(rgb: Uint8Array, file: string): void {
  const c = createCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(CANVAS_WIDTH, CANVAS_HEIGHT);
  for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) {
    img.data[i] = rgb[j];
    img.data[i + 1] = rgb[j + 1];
    img.data[i + 2] = rgb[j + 2];
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  writeFileSync(file, c.toBuffer('image/png'));
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  count: number;
}

function diffBox(a: Uint8Array, b: Uint8Array, y0: number, y1: number): Box {
  const box: Box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, count: 0 };
  for (let y = y0; y < y1; y++) {
    for (let x = 0; x < CANVAS_WIDTH; x++) {
      const i = (y * CANVAS_WIDTH + x) * 3;
      if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > DIFF_LEVEL) {
        box.x0 = Math.min(box.x0, x);
        box.y0 = Math.min(box.y0, y);
        box.x1 = Math.max(box.x1, x);
        box.y1 = Math.max(box.y1, y);
        box.count++;
      }
    }
  }
  return box;
}

const inside = (b: Box, r: Rect): boolean =>
  b.count > 0 && b.x0 >= r.x - BOX_SLACK && b.y0 >= r.y - BOX_SLACK && b.x1 <= r.x + r.width + BOX_SLACK && b.y1 <= r.y + r.height + BOX_SLACK;
const fmtBox = (b: Box): string => (b.count ? `x ${b.x0}–${b.x1}, y ${b.y0}–${b.y1} (${b.count} px)` : 'none');
const fmtRect = (r: Rect): string => `x ${Math.round(r.x)}–${Math.round(r.x + r.width)}, y ${Math.round(r.y)}–${Math.round(r.y + r.height)}`;

/** Where the shared layout says the text goes (measured with the same bundled font). */
function expectedTextRect(text: string): Rect {
  registerOverlayFont();
  const ctx = createCanvas(10, 10).getContext('2d');
  const measure = (line: string, size: number): number => {
    ctx.font = overlayFont(size);
    return ctx.measureText(line).width;
  };
  const l = layoutOverlayText(text, measure)!;
  ctx.font = overlayFont(l.fontSize);
  const width = Math.max(...l.lines.map((line) => ctx.measureText(line).width));
  return { x: l.x, y: l.y, width, height: l.lines.length * l.lineHeight };
}

async function main(): Promise<boolean> {
  mkdirSync(OUT, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'cv-overlays-'));
  const server = createApp({ dataDir, staticDir: null });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const H = { 'x-cv-client': '1' };
  const J = { ...H, 'content-type': 'application/json' };
  const lines: string[] = [];
  let pass = true;
  const check = (ok: boolean, label: string, detail: string): void => {
    pass &&= ok;
    lines.push(`${ok ? 'PASS' : 'FAIL'}  ${label} — ${detail}`);
  };
  try {
    const meta = JSON.parse(readFileSync('fixtures/conversation.json', 'utf8'));
    const project = (await (await fetch(`${base}/api/projects?filename=conversation.mp3`, { method: 'POST', body: new Uint8Array(readFileSync('fixtures/conversation.mp3')), headers: H })).json()) as { id: string };
    const api = `${base}/api/projects/${project.id}`;
    await fetch(`${api}/artwork`, { method: 'PUT', body: new Uint8Array(artworkPng()), headers: H });

    const exportWith = async (scene: SceneSettings, name: string): Promise<string> => {
      let job = (await (await fetch(`${api}/export`, { method: 'POST', body: JSON.stringify({ scene }), headers: J })).json()) as { id: string; status: string; error?: string };
      while (job.status === 'running' || job.status === 'encoding') {
        await new Promise((r) => setTimeout(r, 400));
        job = (await (await fetch(`${base}/api/exports/${job.id}`, { headers: H })).json()) as typeof job;
      }
      if (job.status !== 'done') throw new Error(`export ${job.status}: ${job.error ?? ''}`);
      const file = join(OUT, name);
      writeFileSync(file, new Uint8Array(await (await fetch(`${base}/api/exports/${job.id}/file`)).arrayBuffer()));
      return file;
    };

    const scene: SceneSettings = { ...DEFAULT_SCENE, background: 'artwork', text: OVERLAY_TEXT };
    await fetch(`${api}/trademark`, { method: 'PUT', body: new Uint8Array(trademarkImage('png')), headers: H });
    const withOverlays = await exportWith(scene, 'with-overlays.mp4');
    const fullOpacity = await exportWith({ ...scene, text: '', trademarkOpacity: 1 }, 'trademark-full-opacity.mp4');
    await fetch(`${api}/trademark`, { method: 'DELETE', headers: H });
    const without = await exportWith({ ...scene, text: '' }, 'without-overlays.mp4');
    await fetch(`${api}/trademark`, { method: 'PUT', body: new Uint8Array(trademarkImage('webp')), headers: H });
    const withWebp = await exportWith({ ...scene, text: '' }, 'with-webp-trademark.mp4');

    const report = await verifyExport(withOverlays, optionsFromFixture(meta));
    for (const c of report.checks) check(c.pass, c.name, c.detail);

    const n = Math.round(11.5 * FPS); // inside the pause: the waveform is flat in both files
    const a = await frameRgb(withOverlays, n);
    const b = await frameRgb(without, n);
    savePng(a, join(OUT, `with-overlays-frame-${n}.png`));
    savePng(await frameRgb(withOverlays, Math.round(5 * FPS)), join(OUT, 'with-overlays-frame-150.png'));
    const textRect = expectedTextRect(OVERLAY_TEXT);
    const markRect = trademarkRect(MARK_W, MARK_H);
    const top = diffBox(a, b, 0, CANVAS_HEIGHT / 2);
    const bottom = diffBox(a, b, CANVAS_HEIGHT / 2, CANVAS_HEIGHT);
    check(inside(top, textRect), 'text overlay is drawn only in its top-left box', `changed ${fmtBox(top)}; expected ${fmtRect(textRect)}`);
    check(top.x1 < CANVAS_WIDTH - 40, 'text stays inside the canvas', `right-most text pixel x=${top.x1}`);
    check(inside(bottom, markRect), 'trademark is drawn only in its bottom-right box', `changed ${fmtBox(bottom)}; expected ${fmtRect(markRect)}`);
    // Transparent corner of the trademark image (top-left of the 400x200 PNG, outside the disc).
    const s = markRect.width / MARK_W;
    const tx = Math.round(markRect.x + 8 * s);
    const ty = Math.round(markRect.y + 8 * s);
    const i = (ty * CANVAS_WIDTH + tx) * 3;
    const alphaDiff = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    check(alphaDiff < 12, 'trademark transparency is kept (background shows through)', `difference at transparent corner ${alphaDiff}`);
    const w = await frameRgb(withWebp, n);
    const webpDiff = Math.max(Math.abs(w[i] - b[i]), Math.abs(w[i + 1] - b[i + 1]), Math.abs(w[i + 2] - b[i + 2]));
    const wc = (Math.round(markRect.y + 100 * s) * CANVAS_WIDTH + Math.round(markRect.x + 100 * s)) * 3;
    check(webpDiff < 12 && w[wc] > 200 && w[wc + 1] < 90, 'WebP trademark keeps its transparency too', `difference at transparent corner ${webpDiff}; disc centre rgb(${w[wc]}, ${w[wc + 1]}, ${w[wc + 2]})`);
    const ci = (Math.round(markRect.y + 100 * s) * CANVAS_WIDTH + Math.round(markRect.x + 100 * s)) * 3;
    check(a[ci] > 180 && a[ci + 1] < 90, 'trademark colours are drawn', `disc centre rgb(${a[ci]}, ${a[ci + 1]}, ${a[ci + 2]})`);

    // Opacity: at the default 85% the disc is 85% logo + 15% background; at 100% it is the logo alone.
    const f = await frameRgb(fullOpacity, n);
    const mix = [0, 1, 2].map((c) => 0.85 * f[ci + c] + 0.15 * b[ci + c]);
    const mixErr = Math.max(...[0, 1, 2].map((c) => Math.abs(a[ci + c] - mix[c])));
    check(mixErr < 8, 'trademark is drawn at 85% opacity by default', `disc centre rgb(${a[ci]}, ${a[ci + 1]}, ${a[ci + 2]}); expected ≈ rgb(${mix.map(Math.round).join(', ')})`);
    check(f[ci] > 235 && Math.abs(f[ci + 1] - 45) < 15, 'opacity 100% draws the logo at full strength', `disc centre rgb(${f[ci]}, ${f[ci + 1]}, ${f[ci + 2]}); logo is rgb(255, 45, 85)`);

    // Green Screen vignette, without artwork so the green is plain.
    await fetch(`${api}/artwork`, { method: 'DELETE', headers: H });
    await fetch(`${api}/trademark`, { method: 'DELETE', headers: H });
    const green: SceneSettings = { ...DEFAULT_SCENE, background: 'green' };
    const vig = await frameRgb(await exportWith(green, 'green-vignette.mp4'), n);
    const flat = await frameRgb(await exportWith({ ...green, vignette: 0 }, 'green-no-vignette.mp4'), n);
    savePng(vig, join(OUT, 'green-vignette-frame.png'));
    const at = (rgb: Uint8Array, y: number): number[] => {
      const k = (Math.round(y) * CANVAS_WIDTH + CANVAS_WIDTH / 2) * 3;
      return [rgb[k], rgb[k + 1], rgb[k + 2]];
    };
    const bottomG = at(vig, CANVAS_HEIGHT - 2)[1];
    const midG = at(vig, (vignetteTop(green) + CANVAS_HEIGHT) / 2)[1];
    const topG = at(vig, vignetteTop(green) - 4)[1];
    const wg = waveformGeometry(green.waveform);
    const lineGap = wg.y - wg.amplitude - 30; // just above the tallest wave
    check(bottomG < 110, 'green vignette is clearly dark at the bottom edge', `bottom G=${bottomG} (plain green is 177)`);
    check(midG < bottomG + 120 && midG > bottomG, 'vignette fades smoothly upward', `G bottom ${bottomG} → middle ${midG} → top ${topG}`);
    check(Math.abs(topG - 177) <= 4 && Math.abs(at(vig, lineGap)[1] - 177) <= 4, 'vignette is gone before the waveform', `G just above vignette ${topG}, near waveform ${at(vig, lineGap)[1]}`);
    const flatRows = [CANVAS_HEIGHT - 2, CANVAS_HEIGHT - 200, 200].map((y) => at(flat, y));
    check(flatRows.every(([r0, g0, b0]) => r0 <= 4 && Math.abs(g0 - 177) <= 4 && Math.abs(b0 - 64) <= 4), 'vignette 0% leaves a uniform #00B140', flatRows.map((c) => `rgb(${c.join(',')})`).join(' '));
  } finally {
    server.close();
  }
  for (const line of lines) process.stdout.write(`${line}\n`);
  process.stdout.write(`\nFiles in ${OUT}/\n${pass ? 'All overlay checks passed.' : 'Some overlay checks FAILED.'}\n`);
  return pass;
}

if (process.argv[1]?.endsWith('verify-overlays.ts')) {
  main()
    .then((ok) => process.exit(ok ? 0 : 1))
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
      process.exit(1);
    });
}
