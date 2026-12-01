// End-to-end: import the fixture conversation, label and edit speaker turns,
// check that the preview follows play/pause/seek, the Chrome Green vignette,
// artwork, text and trademark opacity, export the MP4 (with a cancel first)
// and inspect it. There are no voice controls any more: audio plays and
// exports unchanged.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ffmpeg } from '../server/ffmpeg.ts';
import { createCanvas } from '@napi-rs/canvas';
import { verifyExport, optionsFromFixture } from '../scripts/verify-export.ts';
import { compareSnapshotToFrame } from '../scripts/compare-preview-export.ts';
import { writeFixture } from '../scripts/make-fixture.ts';

const OUT = resolve('test-results');
const FIXTURE_DIR = join(OUT, 'fixture');
const WAVE_Y = 1280; // default waveform row (1/3 up from the bottom of 1920)

interface FixtureMeta {
  duration: number;
  turns: Array<{ speaker: string; start: number; end: number }>;
  pause: { start: number; end: number };
}

interface SegmentView {
  id: string;
  speakerId: string | null;
  start: number;
  end: number;
  overlap: boolean;
}

interface StateView {
  speakers: Array<{ id: string; name: string }>;
  segments: SegmentView[];
  scene: { framing: { zoom: number; offsetX: number; offsetY: number } };
}

interface AppHandle {
  store: { state: StateView };
  player: { currentTime: number; displayTime: number; playing: boolean; seek(t: number): void; pause(): void };
}

function makeTrademark(file: string): void {
  const canvas = createCanvas(400, 200); // transparent background
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#FF2D55';
  ctx.beginPath();
  ctx.arc(100, 100, 90, 0, Math.PI * 2);
  ctx.fill();
  writeFileSync(file, canvas.toBuffer('image/png'));
}

/** Grey levels of the preview's waveform band (whole width), as a compact signature. */
async function previewBand(page: Page): Promise<number[]> {
  return page.evaluate((waveY) => {
    const ctx = (document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!;
    const img = ctx.getImageData(0, waveY - 60, 1080, 120).data;
    const out: number[] = [];
    for (let i = 0; i < img.length; i += 4 * 7) out.push(img[i]);
    return out;
  }, WAVE_Y);
}

const bandDistance = (a: number[], b: number[]): number => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

/** Brightness of the line at the very left and right edge of the preview. */
async function previewEdges(page: Page): Promise<[number, number]> {
  return page.evaluate((waveY) => {
    const ctx = (document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!;
    const at = (x: number): number => Math.max(...[-2, -1, 0, 1, 2].map((d) => ctx.getImageData(x, waveY + d, 1, 1).data[0]));
    return [at(1), at(1078)];
  }, WAVE_Y);
}

async function previewPng(page: Page, file: string): Promise<void> {
  const dataUrl = await page.evaluate(() => (document.getElementById('preview') as HTMLCanvasElement).toDataURL('image/png'));
  writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
}

/** Runs fn(window.__cv) in the page; fn must be self-contained (it is sent as source text). */
const app = (page: Page) => (fn: (cv: AppHandle) => unknown): Promise<unknown> =>
  page.evaluate((src) => new Function('cv', `return (${src})(cv);`)((window as unknown as { __cv: unknown }).__cv), fn.toString());

function makeArtwork(file: string, format: 'png' | 'webp', hue: number): void {
  const canvas = createCanvas(1600, 1200); // landscape, so cover-fit leaves horizontal pan room
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 1600, 0);
  g.addColorStop(0, `hsl(${hue},80%,45%)`);
  g.addColorStop(1, `hsl(${hue + 120},80%,45%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 1600, 1200);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(760, 100, 80, 80); // marker near the top centre
  writeFileSync(file, format === 'png' ? canvas.toBuffer('image/png') : canvas.toBuffer('image/webp'));
}

const state = (page: Page): Promise<StateView> =>
  page.evaluate(() => (window as unknown as { __cv: AppHandle }).__cv.store.state);

/** RGB of one preview pixel. */
async function previewPixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(([px, py]) => Array.from((document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!.getImageData(px, py, 1, 1).data.slice(0, 3)), [x, y]);
}

/** RGB of one pixel of MP4 frame n (x, y even: 4:2:0 video crops in 2 px steps). */
async function videoPixel(file: string, n: number, x: number, y: number): Promise<number[]> {
  const { stdout } = await ffmpeg(['-i', file, '-vf', `select=eq(n\\,${n}),crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return [stdout[0], stdout[1], stdout[2]];
}

/** Vertical spread (px) of bright waveform pixels in the preview, around the waveform row. */
async function previewWaveSpread(page: Page): Promise<number> {
  return page.evaluate((waveY) => {
    const canvas = document.getElementById('preview') as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;
    const top = waveY - 130;
    // Newest 0.4 s of the scrolling timeline (it ends at x 1026; older speech stays visible further left).
    const img = ctx.getImageData(930, top, 96, 260).data;
    let first = -1;
    let last = -1;
    for (let row = 0; row < 260; row++) {
      for (let col = 0; col < 96; col++) {
        const i = (row * 96 + col) * 4;
        if (img[i] > 235 && img[i + 1] > 235 && img[i + 2] > 235) {
          if (first < 0) first = row;
          last = row;
          break;
        }
      }
    }
    return first < 0 ? -1 : last - first + 1;
  }, WAVE_Y);
}

async function seekAndSettle(page: Page, t: number): Promise<void> {
  await page.evaluate((time) => (window as unknown as { __cv: AppHandle }).__cv.player.seek(time), t);
  await page.waitForTimeout(250);
}

async function dragTurn(page: Page, start: number, end: number, duration: number): Promise<void> {
  const box = (await page.locator('#timeline').boundingBox())!;
  const x = (t: number): number => box.x + (t / duration) * box.width;
  const y = box.y + box.height / 2;
  await page.mouse.move(x(start), y);
  await page.mouse.down();
  await page.mouse.move(x((start + end) / 2), y, { steps: 4 });
  await page.mouse.move(x(end), y, { steps: 4 });
  await page.mouse.up();
}

/** Dispatches a real drop event carrying the file, as a drag from the desktop would. */
async function dropFile(page: Page, path: string, name: string, type: string): Promise<void> {
  const dataTransfer = await page.evaluateHandle(
    ({ b64, fileName, mime }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], fileName, { type: mime }));
      return dt;
    },
    { b64: readFileSync(path).toString('base64'), fileName: name, mime: type },
  );
  await page.dispatchEvent('#dropzone', 'dragover', { dataTransfer });
  await page.dispatchEvent('#dropzone', 'drop', { dataTransfer });
}

test('choosing an MP3 with the file picker imports it; a non-MP3 gets a clear message', async ({ page }) => {
  const mp3 = await writeFixture(FIXTURE_DIR);
  await page.goto('/');
  await page.setInputFiles('#audio-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await expect(page.locator('#import-error')).toHaveText(/not an MP3/);
  await page.setInputFiles('#audio-input', mp3);
  await expect(page.locator('#file-info')).toHaveText('conversation.mp3 · 0:23.0');
  await expect(page.locator('#editor')).toBeVisible();
});

test('full workflow on the fixture conversation', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  const mp3 = await writeFixture(FIXTURE_DIR);
  const meta = JSON.parse(readFileSync(join(FIXTURE_DIR, 'conversation.json'), 'utf8')) as FixtureMeta;
  const pngPath = join(OUT, 'art.png');
  const webpPath = join(OUT, 'art.webp');
  makeArtwork(pngPath, 'png', 200);
  makeArtwork(webpPath, 'webp', 20);
  const markPath = join(OUT, 'mark.png');
  makeTrademark(markPath);
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Import by dragging the MP3 onto the page
  await page.goto('/');
  await dropFile(page, mp3, 'conversation.mp3', 'audio/mpeg');
  await expect(page.locator('#editor')).toBeVisible();
  await expect(page.locator('#file-info')).toHaveText('conversation.mp3 · 0:23.0');
  // Voice modifiers are gone: no presets, intensity, bypass, Hear, Processed/Original or processing status.
  for (const sel of ['[aria-label="Voice preset"]', '[aria-label="Intensity"]', '[data-hear]', '#listen-processed', '#listen-original', '#render-status']) {
    await expect(page.locator(sel)).toHaveCount(0);
  }
  await expect(page.getByText(/Bypass|Broadcast/)).toHaveCount(0);

  // 2. Speakers: host + two named guests
  await page.getByRole('button', { name: '+ Add guest' }).click();
  const guestCards = page.locator('[data-speaker]:not([data-speaker="host"])');
  await expect(guestCards).toHaveCount(2);
  await guestCards.nth(0).locator('input.name').fill('Amara');
  await guestCards.nth(0).locator('input.name').press('Enter');
  await guestCards.nth(1).locator('input.name').fill('Bilal');
  await guestCards.nth(1).locator('input.name').press('Enter');
  const speakers = (await state(page)).speakers;
  const idOf = (name: string): string => speakers.find((s) => s.name === name)!.id;
  const map: Record<string, string> = { host: 'host', guestA: idOf('Amara'), guestB: idOf('Bilal'), overlap: 'host' };
  await expect(page.locator(`[data-status="${map.guestA}"]`)).toHaveText(/No turns assigned/);

  // 3. Mark every turn by dragging on the timeline with the matching "Mark as" speaker
  for (const turn of meta.turns) {
    await page.locator('#mark-speaker').selectOption(map[turn.speaker]);
    await dragTurn(page, turn.start, turn.end, meta.duration);
  }
  await expect.poll(async () => (await state(page)).segments.length).toBe(meta.turns.length);
  (await state(page)).segments.forEach((s, i) => {
    expect(Math.abs(s.start - meta.turns[i].start)).toBeLessThan(0.1);
    expect(s.speakerId).toBe(map[meta.turns[i].speaker]);
  });
  const overlapIndex = meta.turns.findIndex((t) => t.speaker === 'overlap');
  await page.locator(`[data-turn="${overlapIndex}"]`).getByLabel('Overlap (people talking at once)').check();
  expect((await state(page)).segments[overlapIndex].overlap).toBe(true);
  await expect(page.locator(`[data-status="${map.guestA}"]`)).toHaveText('2 turns assigned');

  // 4. Reassign turn 2 (Amara) to Bilal and back, then split and adjust a boundary
  await page.getByLabel('Turn 2 speaker').selectOption(map.guestB);
  expect((await state(page)).segments[1].speakerId).toBe(map.guestB);
  await page.getByLabel('Turn 2 speaker').selectOption(map.guestA);
  await seekAndSettle(page, 2.0);
  await page.getByRole('button', { name: 'Split at playhead (S)' }).click();
  await expect.poll(async () => (await state(page)).segments.length).toBe(meta.turns.length + 1);
  const afterSplit = (await state(page)).segments;
  expect(afterSplit[0].end).toBeCloseTo(2.0, 1);
  expect(afterSplit[1].speakerId).toBe('host');
  await page.getByLabel('Turn 1 end').fill('1.80');
  await page.getByLabel('Turn 1 end').press('Enter');
  await expect.poll(async () => (await state(page)).segments[0].end).toBeCloseTo(1.8, 2);

  // 5. The preview follows the audio clock: play advances, pause freezes, seek jumps, replay repeats.
  await seekAndSettle(page, 5.0);
  await page.locator('#play').click();
  await page.waitForTimeout(700);
  await page.locator('#play').click(); // pause
  await page.waitForTimeout(150);
  const paused = (await app(page)((cv) => ({ t: cv.player.displayTime, playing: cv.player.playing }))) as { t: number; playing: boolean };
  expect(paused.playing).toBe(false);
  expect(paused.t).toBeGreaterThan(5.3);
  const frozen = await previewBand(page);
  await page.waitForTimeout(500);
  expect(await app(page)((cv) => cv.player.displayTime)).toBe(paused.t); // frozen while paused
  expect(bandDistance(frozen, await previewBand(page))).toBe(0);
  await page.locator('#play').click(); // resume continues from the same spot, no jump
  await page.waitForTimeout(150);
  const resumed = (await app(page)((cv) => cv.player.displayTime)) as number;
  expect(resumed).toBeGreaterThan(paused.t);
  expect(resumed - paused.t).toBeLessThan(0.4);
  await page.locator('#play').click();
  await seekAndSettle(page, 5.3);
  const at53 = await previewBand(page);
  await seekAndSettle(page, 11.6); // seek away: different picture
  expect(bandDistance(at53, await previewBand(page))).toBeGreaterThan(0.5);
  await seekAndSettle(page, 5.3); // and back: identical picture (deterministic)
  expect(bandDistance(at53, await previewBand(page))).toBe(0);
  const [leftEdge, rightEdge] = await previewEdges(page);
  expect(leftEdge).toBeGreaterThan(200);
  expect(rightEdge).toBeGreaterThan(200);

  // 5b. Chrome Green: dark-green vignette at the bottom, gone before the waveform; 0% is uniform green.
  await page.locator('[data-bg="green"]').click();
  await seekAndSettle(page, 11.6);
  const greenBottom = await previewPixel(page, 540, 1918);
  const greenMid = await previewPixel(page, 540, 1660);
  const greenAbove = await previewPixel(page, 540, 1150);
  expect(greenBottom[1]).toBeLessThan(110);
  expect(greenBottom[1]).toBeGreaterThan(greenBottom[0] + 30);
  expect(greenMid[1]).toBeGreaterThan(greenBottom[1]);
  expect(greenAbove).toEqual([0, 177, 64]);
  await page.getByLabel('Vignette').fill('0');
  await page.waitForTimeout(150);
  expect(await previewPixel(page, 540, 1918)).toEqual([0, 177, 64]);
  writeFileSync(join(OUT, 'e2e-green-vignette.json'), JSON.stringify({ greenBottom, greenMid, greenAbove }));
  await page.getByLabel('Vignette').fill('0.85');
  await page.locator('[data-bg="black"]').click();

  // 6. Waveform: flat during the pause, moving during speech (black background)
  await seekAndSettle(page, 11.6);
  const silentSpread = await previewWaveSpread(page);
  await seekAndSettle(page, 2.5); // speech (2.6–2.7 s is a silent gap between syllables)
  const speechSpread = await previewWaveSpread(page);
  expect(silentSpread).toBeGreaterThan(0);
  expect(silentSpread).toBeLessThanOrEqual(8); // only the line thickness
  expect(speechSpread).toBeGreaterThan(silentSpread + 15);
  await page.locator('#preview').screenshot({ path: join(OUT, 'preview-speech.png') });

  // 7. Artwork: upload PNG, zoom + drag to frame it, then replace with WebP
  await page.setInputFiles('#artwork-input', pngPath);
  await expect(page.locator('#artwork-status')).toHaveText('1600×1200');
  await page.getByLabel('Image zoom').fill('1.5');
  const box = (await page.locator('#preview').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 3 + 20, { steps: 5 });
  await page.mouse.up();
  const framing = (await state(page)).scene.framing;
  expect(framing.zoom).toBeCloseTo(1.5, 2);
  expect(framing.offsetX).toBeLessThan(0);
  await page.setInputFiles('#artwork-input', webpPath);
  await expect(page.locator('#artwork-status')).toHaveText('1600×1200');
  await page.getByLabel('Image zoom').fill('1.3');
  await page.getByLabel('Vignette').fill('0.9');
  await seekAndSettle(page, 2.5); // speech (2.6–2.7 s is a silent gap between syllables)
  await page.locator('#preview').screenshot({ path: join(OUT, 'preview-artwork.png') });
  await seekAndSettle(page, 11.6);
  expect(await previewWaveSpread(page)).toBeLessThanOrEqual(8);

  // 7b. Text overlay (top left) and a transparent PNG trademark (bottom right)
  await page.getByLabel('Text overlay').fill('Tomorrow’s Diplomacy\nEpisode 42');
  await page.setInputFiles('#trademark-input', markPath);
  await expect(page.locator('#trademark-status')).toHaveText('400×200');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const ctx = (document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!;
        const text = ctx.getImageData(64, 64, 500, 140).data;
        let bright = 0;
        for (let i = 0; i < text.length; i += 4) if (text[i] > 240 && text[i + 1] > 240 && text[i + 2] > 240) bright++;
        const disc = ctx.getImageData(870, 1807, 1, 1).data; // centre of the red disc (400x200 mark fitted into 194x97 at x 822, y 1759)
        return bright > 1500 && disc[0] > 180 && disc[1] < 90;
      }),
    )
    .toBe(true);
  // Trademark opacity: 85% by default, adjustable, back to full strength at 100%.
  await expect(page.locator('#trademark-opacity')).toHaveValue('0.85');
  const discAt85 = await previewPixel(page, 870, 1807);
  await page.locator('#trademark-opacity').fill('1');
  await page.waitForTimeout(150);
  const discAt100 = await previewPixel(page, 870, 1807);
  expect(discAt100[0]).toBeGreaterThan(250);
  expect(discAt85[0]).toBeLessThan(discAt100[0] - 20);
  await page.locator('#trademark-opacity').fill('0.85');
  await page.waitForTimeout(150);
  expect(await previewPixel(page, 870, 1807)).toEqual(discAt85);
  await seekAndSettle(page, 11.6);
  await page.locator('#preview').screenshot({ path: join(OUT, 'preview-overlays.png') });
  const previewDisc = await previewPixel(page, 870, 1806);
  const previewBottom = await previewPixel(page, 540, 1910);
  await previewPng(page, join(OUT, 'preview-snapshot-348.png'));

  // 8. Export: cancel once, then export fully and inspect the downloaded file
  await page.locator('#export-btn').click();
  await expect(page.locator('#export-cancel')).toBeVisible();
  await page.locator('#export-cancel').click();
  await expect(page.locator('#export-status')).toHaveText(/cancelled/);
  await page.locator('#export-btn').click();
  await expect(page.locator('#export-status')).toHaveText(/Rendering frame|Finishing|Done/);
  await expect(page.locator('#export-download')).toBeVisible({ timeout: 120_000 });
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#export-download').click();
  const download = await downloadPromise;
  const mp4 = join(OUT, 'e2e-export.mp4');
  await download.saveAs(mp4);

  const report = await verifyExport(mp4, optionsFromFixture(meta));
  writeFileSync(join(OUT, 'e2e-export-report.json'), JSON.stringify(report, null, 2));
  for (const c of report.checks) expect.soft(c.pass, `${c.name}: ${c.detail}`).toBe(true);
  // Preview and export match, overlays included (frame 348 = 11.6 s, inside the pause).
  expect(await compareSnapshotToFrame(mp4, join(OUT, 'preview-snapshot-348.png'), 348)).toBeLessThan(3);
  // Trademark opacity and vignette match pixel for pixel (within H.264 rounding).
  const videoDisc = await videoPixel(mp4, 348, 870, 1806);
  const videoBottom = await videoPixel(mp4, 348, 540, 1910);
  writeFileSync(join(OUT, 'e2e-preview-vs-mp4.json'), JSON.stringify({ previewDisc, videoDisc, previewBottom, videoBottom }));
  for (let c = 0; c < 3; c++) {
    expect(Math.abs(previewDisc[c] - videoDisc[c])).toBeLessThanOrEqual(8);
    expect(Math.abs(previewBottom[c] - videoBottom[c])).toBeLessThanOrEqual(8);
  }
  expect(pageErrors).toEqual([]);
});
