// End to end in a real browser: import by drop and file picker, edit the audio
// on the timeline, compare the radio effect while playing, style the video,
// export it, and check that the MP4 has the same edit, sound and pictures.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { ffmpeg, probe } from '../server/ffmpeg.ts';
import { comparePreviewToExport } from '../scripts/compare-preview-export.ts';
import { writeFixture } from '../scripts/make-fixture.ts';
import type { AppState } from '../src/client/state.ts';
import { renderTrack } from '../src/shared/track.ts';
import { decodeWav } from '../src/shared/wav.ts';

const OUT = resolve('test-results');
const FIXTURE_DIR = join(OUT, 'fixture');
const RATE = 48000;
const DURATION = 23;

interface AppHandle {
  store: { state: AppState };
  player: { currentTime: number; playing: boolean };
  audio: { seek(samples: number): void; playhead: number; time: number; visual: { duration: number } | null };
  preview: { videoFrame: number };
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

async function previewPng(page: Page, file: string): Promise<void> {
  const dataUrl = await page.evaluate(() => (document.getElementById('preview') as HTMLCanvasElement).toDataURL('image/png'));
  writeFileSync(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
}

function makeArtwork(file: string, hue: number): void {
  const canvas = createCanvas(1600, 1200); // landscape, so cover-fit leaves horizontal pan room
  const ctx = canvas.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 1600, 0);
  g.addColorStop(0, `hsl(${hue},80%,45%)`);
  g.addColorStop(1, `hsl(${hue + 120},80%,45%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 1600, 1200);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(760, 100, 80, 80); // marker near the top centre
  writeFileSync(file, canvas.toBuffer('image/png'));
}

/** RGB of one preview pixel. */
async function previewPixel(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(([px, py]) => Array.from((document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!.getImageData(px, py, 1, 1).data.slice(0, 3)), [x, y]);
}

/** RGB of one pixel of MP4 frame n (x, y even: 4:2:0 video crops in 2 px steps). */
async function videoPixel(file: string, n: number, x: number, y: number): Promise<number[]> {
  const { stdout } = await ffmpeg(['-i', file, '-vf', `select=eq(n\\,${n}),crop=2:2:${x}:${y}`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  return [stdout[0], stdout[1], stdout[2]];
}

const state = (page: Page): Promise<AppState> => page.evaluate(() => (window as unknown as { __cv: AppHandle }).__cv.store.state);
const clips = async (page: Page): Promise<number[][]> => (await state(page)).edits.present.map((c) => [c.start / RATE, c.end / RATE]);
const playerTime = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as { __cv: AppHandle }).__cv.player.currentTime);
/** The editor is open and the current edit can be played. */
const ready = async (page: Page): Promise<void> => {
  await expect(page.locator('#editor')).toBeVisible();
  await expect(page.locator('#play')).toHaveText('Play');
};

async function seek(page: Page, seconds: number): Promise<void> {
  await page.evaluate((samples) => (window as unknown as { __cv: AppHandle }).__cv.audio.seek(samples), Math.round(seconds * RATE));
  await page.waitForTimeout(200);
}

/** Drags on the timeline between two times of an edit that is `duration` long. */
async function dragTimeline(page: Page, from: number, to: number, duration: number, nudge = 0): Promise<void> {
  const box = (await page.locator('#timeline').boundingBox())!;
  const x = (t: number): number => box.x + (t / duration) * box.width;
  const y = box.y + box.height * 0.6;
  await page.mouse.move(x(from) + nudge, y);
  await page.mouse.down();
  await page.mouse.move(x((from + to) / 2) + nudge, y, { steps: 4 });
  await page.mouse.move(x(to) + nudge, y, { steps: 4 });
  await page.mouse.up();
}

/** Height (px) the waves reach above the line in the preview. */
async function waveHeight(page: Page): Promise<number> {
  return page.evaluate(() => {
    const { data } = (document.getElementById('preview') as HTMLCanvasElement).getContext('2d')!.getImageData(0, 1100, 1080, 180);
    for (let i = 0; i < data.length; i += 4) if (data[i] > 150) return 180 - Math.floor(i / 4 / 1080);
    return 0;
  });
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

async function mp4Audio(file: string): Promise<Float32Array> {
  const { stdout } = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', 'pipe:1']);
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
}

function similarity(a: ArrayLike<number>, b: ArrayLike<number>, from = 0, to = Math.min(a.length, b.length)): number {
  let [dot, ea, eb] = [0, 0, 0];
  for (let i = from; i < to; i++) {
    dot += a[i] * b[i];
    ea += a[i] ** 2;
    eb += b[i] ** 2;
  }
  return dot / Math.sqrt(ea * eb);
}

test('importing: MP3 and M4A by file picker, clear messages for anything else', async ({ page }) => {
  const mp3 = await writeFixture(FIXTURE_DIR);
  const m4a = join(FIXTURE_DIR, 'conversation.m4a');
  await ffmpeg(['-y', '-i', mp3, '-c:a', 'aac', m4a]);
  await page.goto('/');
  await page.setInputFiles('#audio-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await expect(page.locator('#import-error')).toHaveText(/not an MP3 or M4A/);
  await page.setInputFiles('#audio-input', { name: 'broken.m4a', mimeType: 'audio/mp4', buffer: Buffer.alloc(5000, 7) });
  await expect(page.locator('#import-error')).toHaveText(/could not be decoded/);
  await page.setInputFiles('#audio-input', m4a);
  await expect(page.locator('#file-info')).toHaveText('conversation.m4a · 0:23.0');
  await ready(page);
  await page.setInputFiles('#audio-input-2', mp3);
  await expect(page.locator('#file-info')).toHaveText('conversation.mp3 · 0:23.0');
  await expect(page.locator('#import-error')).toBeEmpty();
});

test('layout: the old panels are gone, the title starts blank, Export stays in view', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('#audio-input', await writeFixture(FIXTURE_DIR));
  await ready(page);
  await expect(page.getByText(/Speaker|Guest|Turn|Mark as/)).toHaveCount(0);
  await expect(page.locator('#overlay-text')).toHaveValue('');
  await expect(page.locator('.advanced')).not.toHaveAttribute('open');
  for (const size of [{ width: 1600, height: 1000 }, { width: 1366, height: 680 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await expect(page.locator('#export-btn')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  }
  const top = async (sel: string): Promise<number> => (await page.locator(sel).boundingBox())!.y;
  expect(await top('#preview')).toBeLessThan(await top('#timeline'));
  expect(await top('#timeline')).toBeLessThan(await top('#settings-panel'));
});

test('edit, radio effect, styling and export', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  const mp3 = await writeFixture(FIXTURE_DIR);
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto('/');
  await dropFile(page, mp3, 'conversation.mp3', 'audio/mpeg');
  await ready(page);

  // Split at the playhead: two clips, same sound, no waiting.
  await seek(page, 5);
  await page.locator('#split').click();
  await expect.poll(() => clips(page)).toEqual([[0, 5], [5, DURATION]]);
  await ready(page);

  // Select 13–15 s and cut it: the gap closes.
  await dragTimeline(page, 13, 15, DURATION);
  await expect(page.locator('#edit-message')).toHaveText(/Selected 0:13\.0 – 0:15\.0/);
  await page.locator('#cut').click();
  await ready(page);
  let now = await clips(page);
  expect(now).toHaveLength(3);
  expect(now[1][1]).toBeCloseTo(13, 1);
  expect(now[2][0]).toBeCloseTo(15, 1);
  await expect(page.locator('#file-info')).toHaveText(/0:2[01]\.\d/);

  // Trim the end of the last clip by about a second.
  const length = now.reduce((sum, [a, b]) => sum + b - a, 0);
  await dragTimeline(page, length, length - 1, length, -3);
  await ready(page);
  now = await clips(page);
  expect(now[2][1]).toBeCloseTo(22, 1);

  // Undo everything, then redo everything (buttons and keys).
  await page.locator('#undo').click();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  expect(await clips(page)).toEqual([[0, DURATION]]);
  await expect(page.locator('#undo')).toBeDisabled();
  await page.locator('#redo').click();
  await page.keyboard.press('Control+Shift+Z');
  await page.keyboard.press('Control+y');
  expect(await clips(page)).toEqual(now);
  await ready(page);

  // Play across the join; toggle and move the radio effect without stopping.
  await seek(page, 12.6);
  await page.locator('#play').click();
  await page.waitForTimeout(500);
  await page.locator('#radio-on').click();
  await page.locator('#radio-strength').fill('100');
  await page.waitForTimeout(500);
  await expect(page.locator('#play')).toHaveText('Pause');
  const during = await playerTime(page);
  expect(during).toBeGreaterThan(13.3);
  expect(during).toBeLessThan(15.5);
  await page.locator('#play').click();
  const paused = await playerTime(page);
  await page.waitForTimeout(300);
  expect(await playerTime(page)).toBe(paused);

  // Waves: flat in the pause (10.5–12.5 s), moving in speech, same picture after seeking away and back.
  await seek(page, 12);
  expect(await waveHeight(page)).toBeLessThanOrEqual(8);
  await seek(page, 2.5);
  expect(await waveHeight(page)).toBeGreaterThan(20);
  const snapshot = (): Promise<string> => page.evaluate(() => (document.getElementById('preview') as HTMLCanvasElement).toDataURL());
  const before = await snapshot();
  await seek(page, 8);
  expect(await snapshot()).not.toBe(before);
  await seek(page, 2.5);
  expect(await snapshot()).toBe(before);

  // Green screen, with and without the vignette.
  await page.locator('[data-bg="green"]').click();
  await page.waitForTimeout(150);
  expect((await previewPixel(page, 540, 1918))[1]).toBeLessThan(110);
  await page.locator('#vignette-on').uncheck();
  await page.waitForTimeout(150);
  for (const y of [4, 1000, 1600, 1918]) expect(await previewPixel(page, 540, y)).toEqual([0, 177, 64]);
  await page.locator('#vignette-on').check();
  expect((await state(page)).scene.vignette).toBe(0.85);

  // Artwork: upload, drag to reframe, hide and show again, remove.
  const art = join(OUT, 'art.png');
  makeArtwork(art, 200);
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-bg="artwork"]').click();
  await (await chooser).setFiles(art);
  await expect(page.locator('[data-bg="artwork"]')).toHaveAttribute('aria-pressed', 'true');
  const box = (await page.locator('#preview').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 3, { steps: 5 });
  await page.mouse.up();
  expect((await state(page)).scene.framing.offsetX).toBeLessThan(0);
  await page.locator('#artwork-remove').click();
  await expect(page.locator('[data-bg="black"]')).toHaveAttribute('aria-pressed', 'true');

  // Title (typing must not trigger shortcuts) and trademark at 85% by default.
  await page.locator('#overlay-text').click();
  await page.keyboard.type('Tomorrow’s news s');
  expect(await clips(page)).toEqual(now);
  const mark = join(OUT, 'mark.png');
  makeTrademark(mark);
  await page.setInputFiles('#trademark-input', mark);
  await expect(page.locator('#trademark-opacity')).toHaveValue('0.85');
  await expect.poll(async () => (await previewPixel(page, 870, 1807))[0]).toBeGreaterThan(180);
  await page.locator('[data-bg="green"]').click();

  // Frames 75 (speech), 360 (pause) and 450 (after the join) of the preview, then export.
  const frames = [75, 360, 450];
  for (const f of frames) {
    await seek(page, f / 30);
    await previewPng(page, join(OUT, `preview-${f}.png`));
  }
  await page.locator('#export-btn').click();
  await page.locator('#export-cancel').click();
  await expect(page.locator('#export-status')).toHaveText(/cancelled/);
  await page.locator('#export-btn').click();
  await expect(page.locator('#export-download')).toBeVisible({ timeout: 120_000 });
  const download = page.waitForEvent('download');
  await page.locator('#export-download').click();
  const mp4 = join(OUT, 'e2e-export.mp4');
  await (await download).saveAs(mp4);

  const info = await probe(mp4);
  const video = info.streams.find((s) => s.codec_type === 'video')!;
  expect([video.codec_name, video.width, video.height, video.avg_frame_rate]).toEqual(['h264', 1080, 1920, '30/1']);
  const edited = (await state(page)).edits.present;
  const expectedLength = edited.reduce((sum, c) => sum + c.end - c.start, 0);
  expect(Math.abs(Number(video.duration) - expectedLength / RATE)).toBeLessThan(0.035);

  // The MP4 holds this edit at full radio strength, also right at the join.
  const { stdout } = await ffmpeg(['-i', mp3, '-ar', String(RATE), '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1']);
  const track = renderTrack(decodeWav(stdout), edited, { enabled: true, strength: 100 }).channels[0];
  const heard = await mp4Audio(mp4);
  expect(track.length).toBe(expectedLength);
  expect(similarity(heard, track)).toBeGreaterThan(0.98);
  expect(similarity(heard, track, 12.8 * RATE, 13.2 * RATE)).toBeGreaterThan(0.95);

  // Preview and MP4 show the same pictures at the same times, and different ones at different times.
  for (const r of await comparePreviewToExport(mp4, join(OUT, 'preview'), frames)) expect(r, JSON.stringify(r)).toMatchObject({ pass: true });
  const disc = await previewPixel(page, 870, 1806);
  const videoDisc = await videoPixel(mp4, 360, 870, 1806);
  for (let c = 0; c < 3; c++) expect(Math.abs(disc[c] - videoDisc[c])).toBeLessThanOrEqual(8);
  expect(pageErrors).toEqual([]);
});

/** 2.5 s landscape clip: brightness counts its 75 frames, a coloured stripe marks its centre; loud 3 kHz tone. */
async function makeVideo(file: string): Promise<void> {
  const video = "nullsrc=s=1280x720:r=30:d=2.5,format=yuv420p,geq=lum='if(between(X,600,680),120,40+2*N)':cb='if(between(X,300,340),200,128)':cr=128";
  await ffmpeg(['-y', '-f', 'lavfi', '-i', video, '-f', 'lavfi', '-i', 'sine=f=3000:d=2.5', '-af', 'volume=8', '-shortest', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '6M', '-c:a', 'libopus', file]);
}

const app = <T>(page: Page, read: (cv: AppHandle) => T): Promise<T> => page.evaluate(`(${read.toString()})(window.__cv)`) as Promise<T>;

/** Moves to output frame n and waits until the background video shows it. */
async function showFrame(page: Page, n: number): Promise<void> {
  const rate = (await state(page)).speed.rate;
  await seek(page, (n / 30) * rate);
  await expect.poll(() => app(page, (cv) => cv.preview.videoFrame)).toBe(n);
  await page.waitForTimeout(60);
}

test('speed and background video: preview, seeking, edits and export agree', async ({ page }) => {
  mkdirSync(OUT, { recursive: true });
  const mp3 = await writeFixture(FIXTURE_DIR);
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto('/');
  await page.setInputFiles('#audio-input', mp3);
  await ready(page);
  await expect(page.locator('#preserve-pitch')).toBeChecked();
  await expect(page.locator('#speed-value')).toHaveText('1.00×');

  // Keep 0–9 s and 10–12 s: one cut in the middle, the end trimmed off.
  await dragTimeline(page, 12, DURATION, DURATION);
  await page.locator('#cut').click();
  await ready(page);
  await dragTimeline(page, 9, 10, 12);
  await page.locator('#cut').click();
  await ready(page);
  const edit = await clips(page);

  // Speed changes the duration, not the edits, and the playhead stays on the same source moment.
  await seek(page, 6);
  await page.locator('#speed').fill('1.5');
  await ready(page);
  expect(await clips(page)).toEqual(edit);
  const length = edit.reduce((sum, [a, b]) => sum + b - a, 0);
  await expect(page.locator('#file-info')).toHaveText(`conversation.mp3 · 0:0${(length / 1.5).toFixed(1)}`);
  expect((await app(page, (cv) => cv.audio.playhead)) / RATE).toBeCloseTo(6, 3);
  expect(await playerTime(page)).toBeCloseTo(4, 3);
  await expect(page.locator('#time')).toHaveText(/^0:04\.0 \/ /);

  // While playing, a change carries on from the same moment without stopping.
  await page.locator('#play').click();
  await page.waitForTimeout(400);
  await page.locator('#speed').fill('0.75');
  await page.locator('#preserve-pitch').uncheck();
  await page.waitForTimeout(1500);
  await expect(page.locator('#play')).toHaveText('Pause');
  const heard = (await app(page, (cv) => cv.audio.playhead)) / RATE;
  expect(heard).toBeGreaterThan(7);
  expect(heard).toBeLessThan(9.3);
  expect(await playerTime(page)).toBeCloseTo(heard / 0.75, 0);
  await page.locator('#play').click();

  // Background video by file picker, framed with the slider and by dragging.
  const video = join(OUT, 'loop.webm');
  await makeVideo(video);
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-bg="artwork"]').click();
  await (await chooser).setFiles(video);
  await expect(page.locator('[data-bg="artwork"]')).toHaveAttribute('aria-pressed', 'true');
  expect((await state(page)).project?.artwork).toMatchObject({ width: 1280, height: 720, frames: 75 });
  await page.locator('#art-zoom').fill('1.3');
  const box = (await page.locator('#preview').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 3, { steps: 4 });
  await page.mouse.up();
  expect((await state(page)).scene.framing).toMatchObject({ zoom: 1.3 });
  expect((await state(page)).scene.framing.offsetX).toBeLessThan(0);
  expect(await page.locator('video, audio').count()).toBe(0); // nothing on the page could play its sound

  // It runs on the finished video's clock and starts over after 75 frames.
  const grey = async (n: number): Promise<number> => {
    await showFrame(page, n);
    return (await previewPixel(page, 60, 700))[1];
  };
  const [a, b, again] = [await grey(10), await grey(60), await grey(85)];
  expect(b).toBeGreaterThan(a + 60);
  expect(Math.abs(again - a)).toBeLessThanOrEqual(2);
  await page.locator('#play').click();
  await page.waitForTimeout(700);
  for (let i = 0; i < 12; i++) {
    const lag = await app(page, (cv) => Math.floor(cv.audio.time * 30) - cv.preview.videoFrame);
    expect(Math.abs(lag)).toBeLessThanOrEqual(3);
    await page.waitForTimeout(130);
  }
  await page.locator('#play').click();

  // Unsupported files leave the current video in place.
  await page.setInputFiles('#artwork-input', { name: 'fake.mp4', mimeType: 'video/mp4', buffer: Buffer.from('this is not a video at all, only text in disguise') });
  await expect(page.getByText(/must be a JPG, PNG or WebP photo, or an MP4 or WebM video/)).toBeVisible();
  await page.setInputFiles('#artwork-input', mp3);
  expect((await state(page)).project?.artwork?.frames).toBe(75);

  // Title, trademark, radio effect; then preview pictures against the MP4.
  await page.locator('#overlay-text').fill('Over the video');
  const mark = join(OUT, 'mark.png');
  makeTrademark(mark);
  await page.setInputFiles('#trademark-input', mark);
  await page.locator('#radio-on').click();
  await page.locator('#speed').fill('1.5');
  await page.locator('#preserve-pitch').check();
  await ready(page);
  await page.waitForTimeout(1500);
  const frames = [50, 110, 190];
  for (const f of frames) {
    await showFrame(page, f);
    await previewPng(page, join(OUT, `video-${f}.png`));
  }
  await page.screenshot({ path: join(OUT, 'editor-video.png') });
  await page.locator('#export-btn').click();
  await expect(page.locator('#export-download')).toBeVisible({ timeout: 120_000 });
  const download = page.waitForEvent('download');
  await page.locator('#export-download').click();
  const mp4 = join(OUT, 'e2e-video.mp4');
  await (await download).saveAs(mp4);
  const info = await probe(mp4);
  expect(info.streams.filter((s) => s.codec_type === 'audio')).toHaveLength(1);
  for (const s of info.streams) expect(Math.abs(Number(s.duration) - length / 1.5)).toBeLessThan(0.04);
  const { stdout } = await ffmpeg(['-i', mp3, '-ar', String(RATE), '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1']);
  const s = await state(page);
  expect(similarity(await mp4Audio(mp4), renderTrack(decodeWav(stdout), s.edits.present, s.radio, s.speed).channels[0])).toBeGreaterThan(0.98);
  for (const r of await comparePreviewToExport(mp4, join(OUT, 'video'), frames)) expect(r, JSON.stringify(r)).toMatchObject({ fullMean: expect.closeTo(0, -1), pass: true });

  // Replace the video with a photo, then remove it.
  makeArtwork(join(OUT, 'art.png'), 200);
  await page.setInputFiles('#artwork-input', join(OUT, 'art.png'));
  await expect.poll(async () => (await state(page)).project?.artwork?.width).toBe(1600);
  expect(await app(page, (cv) => cv.preview.videoFrame)).toBe(-1);
  await page.locator('#artwork-remove').click();
  await expect(page.locator('[data-bg="black"]')).toHaveAttribute('aria-pressed', 'true');
  expect(pageErrors).toEqual([]);
});
