// Test harness (not deployed): drives the real BrowserEngine and Preview in a
// browser that can't be automated directly (headless Windows Chrome/Edge).
// It runs a scripted project, cancels one export, completes a second one, and
// posts the MP4, preview snapshots and timings back to the test server.
import { BrowserEngine } from '../src/client/engine/browser-engine.ts';
import { Preview } from '../src/client/preview.ts';
import type { ExportUpdate } from '../src/client/engine/types.ts';
import { DEFAULT_SCENE, FPS, type SceneSettings } from '../src/shared/scene.ts';
import type { VisualData } from '../src/shared/visual.ts';

const params = new URLSearchParams(location.search);
const tag = params.get('b') ?? 'harness';
const source = params.get('src') ?? 'conversation.mp3';
const snapshotFrames = (params.get('snap') ?? '78,165,348,450').split(',').filter(Boolean).map(Number);
const out = document.getElementById('o')!;
const TERMINAL = ['done', 'failed', 'cancelled'];

interface Report {
  tag: string;
  ok: boolean;
  error?: string;
  ua: string;
  source: string;
  durationSeconds?: number;
  importMs?: number;
  cancelStatus?: string;
  exportMs?: number;
  mp4Bytes?: number;
  jsHeapMB?: number;
}

const report: Report = { tag, ok: false, ua: navigator.userAgent, source };
const heap = (): number | undefined => {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return m ? Math.round(m.usedJSHeapSize / 1e6) : undefined;
};
const post = (path: string, body: BodyInit, query = ''): Promise<Response> =>
  fetch(`${path}?b=${encodeURIComponent(tag)}${query}`, { method: 'POST', body });
const step = (text: string): void => {
  out.textContent = text;
};

async function makeArtwork(): Promise<File> {
  const c = new OffscreenCanvas(1600, 1200);
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 1600, 0);
  grad.addColorStop(0, 'hsl(200,80%,45%)');
  grad.addColorStop(1, 'hsl(320,80%,45%)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 1600, 1200);
  g.fillStyle = '#fff';
  g.fillRect(760, 100, 80, 80);
  return new File([await c.convertToBlob({ type: 'image/webp', quality: 0.95 })], 'art.webp', { type: 'image/webp' });
}

/** Small PNG with a transparent background, to check the trademark keeps its alpha. */
async function makeTrademark(): Promise<File> {
  const c = new OffscreenCanvas(400, 200);
  const g = c.getContext('2d')!;
  g.fillStyle = '#FF2D55';
  g.beginPath();
  g.arc(100, 100, 90, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#FFD60A';
  g.fillRect(220, 40, 160, 120);
  return new File([await c.convertToBlob({ type: 'image/png' })], 'mark.png', { type: 'image/png' });
}

export const HARNESS_TEXT = 'Tomorrow’s Diplomacy\nEpisode 42 — a very long line that has to wrap inside the canvas';

/** Runs one export to completion; optionally cancels it as soon as frames start flowing. */
async function runExport(engine: BrowserEngine, scene: SceneSettings, cancelEarly: boolean): Promise<ExportUpdate> {
  let finish: (u: ExportUpdate) => void = () => undefined;
  const finished = new Promise<ExportUpdate>((resolve) => (finish = resolve));
  let cancelRequested = false;
  let handle: { cancel(): Promise<void> } | null = null;
  handle = await engine.startExport(scene, (u) => {
    step(`export ${u.status} ${u.framesDone}/${u.totalFrames}`);
    if (cancelEarly && handle && !cancelRequested && u.framesDone > 0) {
      cancelRequested = true;
      void handle.cancel();
    }
    if (TERMINAL.includes(u.status)) finish(u);
  });
  return finished;
}

async function snapshots(scene: SceneSettings, visual: VisualData, artworkUrl: string, trademarkUrl: string): Promise<void> {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1920;
  document.body.append(canvas);
  let t = 0;
  const preview = new Preview(canvas, { scene: () => scene, time: () => t, visual: () => visual, visualKey: () => 'imported' }, () => undefined);
  await preview.setImage('artwork', artworkUrl);
  await preview.setImage('trademark', trademarkUrl);
  await document.fonts.ready;
  await new Promise((r) => setTimeout(r, 300)); // let the overlay font finish loading
  for (const frame of snapshotFrames) {
    t = frame / FPS;
    preview.invalidate();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const png = await new Promise<Blob>((res) => canvas.toBlob((b) => res(b!), 'image/png'));
    await post('snapshot', png, `&t=${frame}`);
  }
}

async function run(): Promise<void> {
  const engine = new BrowserEngine();
  const support = await engine.exportSupport();
  if (support) throw new Error(support);

  step('importing');
  const t0 = performance.now();
  const blob = await (await fetch(source)).blob();
  const project = await engine.importAudio(new File([blob], source, { type: 'audio/mpeg' }));
  report.durationSeconds = project.info.duration;
  report.importMs = Math.round(performance.now() - t0);

  const art = await engine.setImage('artwork', await makeArtwork());
  const mark = await engine.setImage('trademark', await makeTrademark());
  const scene: SceneSettings = { ...DEFAULT_SCENE, vignette: 0.9, framing: { zoom: 1.2, offsetX: 0.3, offsetY: 0 }, text: HARNESS_TEXT };

  report.cancelStatus = (await runExport(engine, scene, true)).status;

  step('exporting');
  const t2 = performance.now();
  const done = await runExport(engine, scene, false);
  if (done.status !== 'done' || !done.downloadUrl) throw new Error(`export ${done.status}: ${done.error ?? ''}`);
  report.exportMs = Math.round(performance.now() - t2);
  report.jsHeapMB = heap();
  const mp4 = await (await fetch(done.downloadUrl)).arrayBuffer();
  report.mp4Bytes = mp4.byteLength;
  await post('upload', mp4);
  if (snapshotFrames.length > 0) await snapshots(scene, project.visual, art.url, mark.url);
  report.ok = true;
}

run()
  .catch((err: unknown) => {
    report.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  })
  .finally(async () => {
    step(JSON.stringify(report, null, 1));
    await post('result', JSON.stringify(report));
  });
