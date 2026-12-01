// End-to-end: import the fixture conversation, mark and reassign speaker
// turns, compare original vs processed playback, frame artwork, check the
// waveform during silence, export the MP4 (with a cancel first) and inspect it.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { verifyExport, optionsFromFixture } from '../scripts/verify-export.ts';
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
  render: { status: string; version: number | null; analysis: Array<{ speakerId: string; detectedF0: number | null; shift: { pitchSemitones: number } | null }> };
  scene: { framing: { zoom: number; offsetX: number; offsetY: number } };
}

interface AppHandle {
  store: { state: StateView };
  player: { currentTime: number; playing: boolean; listeningTo: string; seek(t: number): void };
}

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

async function waitForRender(page: Page, previousVersion: number | null): Promise<number> {
  await expect
    .poll(async () => {
      const s = await state(page);
      return s.render.status === 'ready' && s.render.version !== previousVersion ? s.render.version : null;
    })
    .not.toBeNull();
  return (await state(page)).render.version as number;
}

/** Vertical spread (px) of bright waveform pixels in the preview, around the waveform row. */
async function previewWaveSpread(page: Page): Promise<number> {
  return page.evaluate((waveY) => {
    const canvas = document.getElementById('preview') as HTMLCanvasElement;
    const ctx = canvas.getContext('2d')!;
    const top = waveY - 130;
    const img = ctx.getImageData(380, top, 320, 260).data; // central part of the 360..720 line
    let first = -1;
    let last = -1;
    for (let row = 0; row < 260; row++) {
      for (let col = 0; col < 320; col++) {
        const i = (row * 320 + col) * 4;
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
  await waitForRender(page, null);
});

test('full workflow on the fixture conversation', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  const mp3 = await writeFixture(FIXTURE_DIR);
  const meta = JSON.parse(readFileSync(join(FIXTURE_DIR, 'conversation.json'), 'utf8')) as FixtureMeta;
  const pngPath = join(OUT, 'art.png');
  const webpPath = join(OUT, 'art.webp');
  makeArtwork(pngPath, 'png', 200);
  makeArtwork(webpPath, 'webp', 20);
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Import by dragging the MP3 onto the page
  await page.goto('/');
  await dropFile(page, mp3, 'conversation.mp3', 'audio/mpeg');
  await expect(page.locator('#editor')).toBeVisible();
  await expect(page.locator('#file-info')).toHaveText('conversation.mp3 · 0:23.0');
  let version = await waitForRender(page, null);

  // 2. Speakers: host + two named guests
  await page.getByRole('button', { name: '+ Add guest' }).click();
  const guestCards = page.locator('[data-speaker]:not([data-speaker="host"])');
  await expect(guestCards).toHaveCount(2);
  await guestCards.nth(0).locator('input.name').fill('Amara');
  await guestCards.nth(0).locator('input.name').press('Enter');
  await guestCards.nth(1).locator('input.name').fill('Bilal');
  await guestCards.nth(1).locator('input.name').press('Enter');
  await guestCards.nth(1).getByLabel('Voice preset').selectOption('man');
  const speakers = (await state(page)).speakers;
  const idOf = (name: string): string => speakers.find((s) => s.name === name)!.id;
  const map: Record<string, string> = { host: 'host', guestA: idOf('Amara'), guestB: idOf('Bilal'), overlap: 'host' };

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
  await page.locator(`[data-turn="${overlapIndex}"]`).getByLabel('Overlap: keep original').check();
  version = await waitForRender(page, version);
  const amara = (await state(page)).render.analysis.find((a) => a.speakerId === map.guestA)!;
  expect(amara.detectedF0).toBeGreaterThan(180); // guestA voice is ~195 Hz
  expect(amara.shift!.pitchSemitones).toBeGreaterThan(0); // Woman preset nudges up toward 205 Hz

  // 4. Reassign turn 2 (Amara) to Bilal and back, then split and adjust a boundary
  await page.getByLabel('Turn 2 speaker').selectOption(map.guestB);
  version = await waitForRender(page, version);
  expect((await state(page)).segments[1].speakerId).toBe(map.guestB);
  await page.getByLabel('Turn 2 speaker').selectOption(map.guestA);
  version = await waitForRender(page, version);
  await seekAndSettle(page, 2.0);
  await page.getByRole('button', { name: 'Split at playhead (S)' }).click();
  await expect.poll(async () => (await state(page)).segments.length).toBe(meta.turns.length + 1);
  const afterSplit = (await state(page)).segments;
  expect(afterSplit[0].end).toBeCloseTo(2.0, 1);
  expect(afterSplit[1].speakerId).toBe('host');
  await page.getByLabel('Turn 1 end').fill('1.80');
  await page.getByLabel('Turn 1 end').press('Enter');
  await expect.poll(async () => (await state(page)).segments[0].end).toBeCloseTo(1.8, 2);
  version = await waitForRender(page, version);

  // 5. Original vs processed at the same position, while playing
  await seekAndSettle(page, 5.0);
  await page.locator('#play').click();
  await page.waitForTimeout(700);
  const before = await page.evaluate(() => (window as unknown as { __cv: AppHandle }).__cv.player.currentTime);
  await page.locator('#listen-original').click();
  await page.waitForTimeout(150);
  const after = await page.evaluate(() => {
    const p = (window as unknown as { __cv: AppHandle }).__cv.player;
    return { t: p.currentTime, src: p.listeningTo, playing: p.playing };
  });
  expect(after.src).toBe('original');
  expect(after.playing).toBe(true);
  expect(after.t).toBeGreaterThan(before - 0.05);
  expect(after.t - before).toBeLessThan(0.4); // continued from the same spot
  await page.locator('#listen-processed').click();
  await page.waitForTimeout(150);
  expect(await page.evaluate(() => (window as unknown as { __cv: AppHandle }).__cv.player.listeningTo)).toBe('processed');
  await page.locator('#play').click();

  // 6. Waveform: flat during the pause, moving during speech (black background)
  await seekAndSettle(page, 11.6);
  const silentSpread = await previewWaveSpread(page);
  await seekAndSettle(page, 2.6);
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
  await seekAndSettle(page, 2.6);
  await page.locator('#preview').screenshot({ path: join(OUT, 'preview-artwork.png') });
  await seekAndSettle(page, 11.6);
  expect(await previewWaveSpread(page)).toBeLessThanOrEqual(8);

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
  expect(pageErrors).toEqual([]);
});
