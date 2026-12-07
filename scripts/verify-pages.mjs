// Runs the static GitHub Pages build in an installed browser with real codecs
// (Playwright's own Chromium cannot decode AAC or encode H.264). Imports each
// recording, splits, cuts, toggles the radio effect, exports the MP4 and saves
// it with matching preview pictures. From WSL, run it with Windows Node.
//
// Usage: npm run preview:pages   (in another terminal)
//        node scripts/verify-pages.mjs <out-folder> <recording.mp3|.m4a> [...]
// Env:   BROWSER=chrome|msedge   BASE=http://localhost:4173/Project-Visualizer/
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [out, ...recordings] = process.argv.slice(2);
const BASE = process.env.BASE ?? 'http://localhost:4173/Project-Visualizer/';
const SNAPSHOT_FRAMES = [75, 240, 330];
const KEEP_SECONDS = 14; // keeps the test export short

const browser = await chromium.launch({ channel: process.env.BROWSER ?? 'chrome', args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const requests = [];
const errors = [];
page.on('request', (r) => requests.push(r.url()));
page.on('pageerror', (e) => errors.push(e.message));

const ready = () => page.waitForFunction(() => !document.getElementById('editor').hidden && document.getElementById('play').textContent === 'Play' && !document.body.classList.contains('busy'));
const seek = async (seconds) => {
  await page.evaluate((t) => window.__cv.audio.seek(Math.round(t * 48000)), seconds);
  await page.waitForTimeout(200);
};
const length = () => page.evaluate(() => window.__cv.store.state.edits.present.reduce((sum, c) => sum + c.end - c.start, 0) / 48000);
async function cut(from, to) {
  const total = await length();
  const box = await page.locator('#timeline').boundingBox();
  const x = (t) => Math.min(box.x + box.width - 1, box.x + (t / total) * box.width);
  await page.mouse.move(x(from), box.y + 60);
  await page.mouse.down();
  await page.mouse.move(x(to), box.y + 60, { steps: 6 });
  await page.mouse.up();
  const started = Date.now();
  await page.locator('#cut').click();
  await ready();
  return Date.now() - started;
}

async function check(file, strength) {
  const name = basename(file).replace(/\W+/g, '-');
  await page.goto(BASE);
  const started = Date.now();
  await page.setInputFiles('#audio-input', { name: basename(file), mimeType: '', buffer: readFileSync(file) });
  await ready();
  const report = { name, importMs: Date.now() - started, sourceSeconds: await length(), exportProblem: null };
  await seek(4);
  await page.locator('#split').click();
  report.cutMs = await cut(KEEP_SECONDS + 2, report.sourceSeconds);
  await cut(6, 8);
  await page.locator('#undo').click();
  await page.locator('#redo').click();
  await ready();
  await seek(5.5);
  await page.locator('#play').click();
  if (strength > 0) {
    await page.locator('#radio-on').click();
    await page.locator('#radio-strength').fill(String(strength));
  }
  await page.waitForTimeout(1500); // plays across the join at about 6 s
  report.playedTo = await page.evaluate(() => window.__cv.player.currentTime);
  await page.locator('#play').click();
  const state = await page.evaluate(() => window.__cv.store.state);
  report.clips = state.edits.present.map(({ start, end }) => ({ start, end }));
  report.radio = state.radio;
  await page.waitForTimeout(3000); // wave data for the new radio setting
  for (const frame of SNAPSHOT_FRAMES) {
    await seek(frame / 30);
    const url = await page.evaluate(() => document.getElementById('preview').toDataURL('image/png'));
    writeFileSync(join(out, `${name}-${frame}.png`), Buffer.from(url.split(',')[1], 'base64'));
  }
  if (await page.locator('#export-btn').isDisabled()) {
    report.exportProblem = await page.locator('#export-error').textContent();
    return report;
  }
  const exporting = Date.now();
  await page.locator('#export-btn').click();
  await page.locator('#export-download').waitFor({ timeout: 180_000 });
  report.exportMs = Date.now() - exporting;
  const download = page.waitForEvent('download');
  await page.locator('#export-download').click();
  await (await download).saveAs(join(out, `${name}.mp4`));
  return report;
}

const reports = [];
for (const [i, file] of recordings.entries()) reports.push(await check(file, i % 2 ? 0 : 100));
const outside = requests.filter((u) => /\/api\//.test(u) || !(u.startsWith(BASE) || /^(blob|data):/.test(u)));
const result = { browser: browser.version(), reports, errors, outsideRequests: outside };
writeFileSync(join(out, 'report.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
await browser.close();
process.exitCode = errors.length || outside.length ? 1 : 0;
