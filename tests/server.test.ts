// Integration: the HTTP API end to end, including a real MP4 export that is
// inspected with ffprobe/frame analysis, and a negative control proving the
// sync check catches a shifted audio track.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { request as httpRequest, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createCanvas } from '@napi-rs/canvas';
import { startServer } from '../server/main.ts';
import { ffmpeg } from '../server/ffmpeg.ts';
import { FIXTURE_TURNS, writeFixture } from '../scripts/make-fixture.ts';
import { optionsFromFixture, verifyExport } from '../scripts/verify-export.ts';

let server: Server;
let base: string;
let dir: string;
let mp3: Blob;
let projectId: string;
const H = { 'x-cv-client': '1' };

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const post = (path: string, body: BodyInit, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}${path}`, { method: 'POST', body, headers: { ...H, ...headers } });

const SPEAKERS = [
  { id: 'host', role: 'host', name: 'Host', broadcast: true, bypass: false },
  { id: 'g1', role: 'guest', name: 'Amara', preset: 'woman', intensity: 0.6, bypass: false },
  { id: 'g2', role: 'guest', name: 'Bilal', preset: 'man', intensity: 0.6, bypass: false },
];
const SEGMENTS = FIXTURE_TURNS.map((t, i) => ({
  id: `s${i}`,
  start: t.start,
  end: t.end,
  speakerId: ({ host: 'host', guestA: 'g1', guestB: 'g2', overlap: 'host' } as Record<string, string>)[t.speaker],
  overlap: t.speaker === 'overlap',
}));

async function waitForJob(id: string): Promise<Record<string, unknown>> {
  for (;;) {
    const job = await json(await fetch(`${base}/api/exports/${id}`));
    if (!['running', 'encoding'].includes(job.status as string)) return job;
    await new Promise((r) => setTimeout(r, 300));
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cv-server-'));
  mp3 = new Blob([readFileSync(await writeFixture(join(dir, 'fixture')))]);
  server = await startServer(0, { dataDir: join(dir, 'data'), staticDir: null });
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

describe('security guards', () => {
  test('state-changing requests without the client header are refused (CSRF)', async () => {
    const res = await fetch(`${base}/api/projects?filename=a.mp3`, { method: 'POST', body: mp3 });
    expect(res.status).toBe(403);
  });

  test('requests for a foreign Host are refused (DNS rebinding)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${base}/api/exports/x`, { headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  test('path traversal in project ids is rejected', async () => {
    const res = await fetch(`${base}/api/projects/..%2F..%2Fetc`);
    expect(res.status).toBe(404);
  });

  test('oversized uploads are refused before reading the body', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${base}/api/projects?filename=big.mp3`,
        { method: 'POST', headers: { ...H, 'content-length': String(600 * 1024 * 1024) } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on('error', () => undefined);
      req.write(Buffer.alloc(1024));
      setTimeout(() => reject(new Error('no response')), 5000);
    });
    expect(status).toBe(413);
  });

  test('unknown routes and missing projects give 404 JSON errors', async () => {
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
    const missing = await fetch(`${base}/api/projects/00000000-0000-0000-0000-000000000000`);
    expect(missing.status).toBe(404);
    expect((await json(missing)).error).toMatch(/not found/i);
    expect((await fetch(`${base}/api/exports/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/exports/nope`, { method: 'DELETE', headers: H })).status).toBe(404);
  });

  test('malformed URLs get a 400, not a server error', async () => {
    expect((await fetch(`${base}/api/projects/%E0%A4%A`)).status).toBe(400);
  });

  test('a streamed upload that grows past the limit gets a 413 the client can read', async () => {
    const { MAX_AUDIO_BYTES } = await import('../server/main.ts');
    expect(MAX_AUDIO_BYTES).toBeGreaterThan(0);
    const status = await new Promise<number>((resolve, reject) => {
      // No content-length (chunked), so the limit is enforced while streaming.
      const req = httpRequest(`${base}/api/projects?filename=big.mp3`, { method: 'POST', headers: { ...H, 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      const chunk = Buffer.alloc(8 * 1024 * 1024);
      let sent = 0;
      const pump = (): void => {
        while (sent <= MAX_AUDIO_BYTES) {
          sent += chunk.length;
          if (!req.write(chunk)) {
            req.once('drain', pump);
            return;
          }
        }
        req.end();
      };
      pump();
    });
    expect(status).toBe(413);
  });

  test('recordings longer than 30 minutes are refused with a clear message', async () => {
    const long = join(dir, 'long.mp3');
    await ffmpeg(['-y', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1900', '-c:a', 'libmp3lame', '-b:a', '8k', long]);
    const res = await post('/api/projects?filename=long.mp3', new Blob([readFileSync(long)]));
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/limit is 30 minutes/);
  });

  test('without a built UI the root explains how to start it', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(404);
    expect((await json(res)).error).toMatch(/npm start/);
  });
});

describe('static UI serving', () => {
  let staticServer: Server;
  let staticBase: string;

  beforeAll(async () => {
    const ui = join(dir, 'ui');
    mkdirSync(join(ui, 'assets'), { recursive: true });
    writeFileSync(join(ui, 'index.html'), '<!doctype html><title>ui</title>');
    writeFileSync(join(ui, 'assets', 'app.js'), 'console.info(1)');
    writeFileSync(join(dir, 'secret.txt'), 'outside');
    staticServer = await startServer(0, { dataDir: join(dir, 'data2'), staticDir: ui });
    staticBase = `http://localhost:${(staticServer.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    staticServer?.close();
  });

  test('serves index.html, assets with MIME types, and falls back to index for unknown paths', async () => {
    const index = await fetch(`${staticBase}/`);
    expect(index.headers.get('content-type')).toMatch(/text\/html/);
    const asset = await fetch(`${staticBase}/assets/app.js`);
    expect(asset.headers.get('content-type')).toMatch(/javascript/);
    expect(await (await fetch(`${staticBase}/some/route`)).text()).toContain('<title>ui</title>');
  });

  test('never serves files outside the UI folder', async () => {
    const res = await fetch(`${staticBase}/..%2Fsecret.txt`);
    expect(await res.text()).not.toContain('outside');
  });
});

describe('import', () => {
  test('rejects non-MP3 names and undecodable data with a clear message', async () => {
    const wrongName = await post('/api/projects?filename=song.wav', mp3);
    expect(wrongName.status).toBe(400);
    expect((await json(wrongName)).error).toMatch(/MP3/);
    const garbage = await post('/api/projects?filename=broken.mp3', new Blob([new Uint8Array(4096).fill(7)]));
    expect(garbage.status).toBe(400);
    expect((await json(garbage)).error).toMatch(/readable audio|decode/i);
  });

  test('imports the fixture and reports filename + duration', async () => {
    const res = await post('/api/projects?filename=conversation.mp3', mp3);
    expect(res.status).toBe(201);
    const meta = await json(res);
    expect(meta).toMatchObject({ filename: 'conversation.mp3', sampleRate: 48000, channels: 1 });
    expect(meta.duration).toBeCloseTo(23, 3);
    projectId = meta.id as string;
  });

  test('serves the original audio with Range support for seeking', async () => {
    const res = await fetch(`${base}/api/projects/${projectId}/original.wav`, { headers: { range: 'bytes=100-199' } });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toMatch(/^bytes 100-199\//);
    expect((await res.arrayBuffer()).byteLength).toBe(100);
    const suffix = await fetch(`${base}/api/projects/${projectId}/original.wav`, { headers: { range: 'bytes=-50' } });
    expect(suffix.status).toBe(206);
    expect((await suffix.arrayBuffer()).byteLength).toBe(50);
    const outOfRange = await fetch(`${base}/api/projects/${projectId}/original.wav`, { headers: { range: 'bytes=999999999-' } });
    expect(outOfRange.status).toBe(416);
  });

  test('serves overview peaks (one byte per 10 ms)', async () => {
    const res = await fetch(`${base}/api/projects/${projectId}/peaks`);
    expect((await res.arrayBuffer()).byteLength).toBe(2300);
  });
});

describe('processing and artwork', () => {
  test('rejects a body that is not JSON', async () => {
    const res = await post(`/api/projects/${projectId}/render`, 'not json', { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/JSON/);
  });

  test('rejects malformed speakers/segments', async () => {
    const res = await post(`/api/projects/${projectId}/render`, JSON.stringify({ speakers: [], segments: [] }), { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/host/);
  });

  test('renders processed audio and waveform data', async () => {
    const res = await post(`/api/projects/${projectId}/render`, JSON.stringify({ speakers: SPEAKERS, segments: SEGMENTS }), { 'content-type': 'application/json' });
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out.version).toBe(1);
    expect(out.processedTurns).toBe(SEGMENTS.filter((s) => !s.overlap).length);
    const wav = await fetch(`${base}/api/projects/${projectId}/processed/1`);
    expect(wav.status).toBe(200);
    expect(Number(wav.headers.get('content-length'))).toBe(44 + 23 * 48000 * 2);
  });

  test('accepts JPG/PNG/WebP artwork, rejects other files, and supports replace + remove', async () => {
    const put = (body: Uint8Array): Promise<Response> => fetch(`${base}/api/projects/${projectId}/artwork`, { method: 'PUT', body: new Blob([new Uint8Array(body)]), headers: H });
    const text = await put(new TextEncoder().encode('definitely not an image, just text padding'));
    expect(text.status).toBe(400);
    const canvas = createCanvas(1200, 900);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#3366aa';
    ctx.fillRect(0, 0, 1200, 900);
    for (const [mime, version] of [['image/png', 1], ['image/jpeg', 2], ['image/webp', 3]] as const) {
      const res = await put(canvas.toBuffer(mime as 'image/png'));
      expect(res.status).toBe(200);
      expect((await json(res)).artwork).toMatchObject({ version, width: 1200, height: 900 });
    }
    expect((await json(await fetch(`${base}/api/projects/${projectId}/artwork`, { method: 'DELETE', headers: H }))).artwork).toBeNull();
    await put(canvas.toBuffer('image/png')); // keep artwork for the export below
  });
});

describe('export', () => {
  const scene = { background: 'black', vignette: 0.85, framing: { zoom: 1.2, offsetX: 0.3, offsetY: 0 } };

  test('can be cancelled, leaving no file', async () => {
    const start = await post(`/api/projects/${projectId}/export`, JSON.stringify({ renderVersion: 1, scene }), { 'content-type': 'application/json' });
    expect(start.status).toBe(202);
    const job = await json(start);
    const second = await post(`/api/projects/${projectId}/export`, JSON.stringify({ renderVersion: 1, scene }), { 'content-type': 'application/json' });
    expect(second.status).toBe(409); // one export at a time per project
    await fetch(`${base}/api/exports/${job.id}`, { method: 'DELETE', headers: H });
    const done = await waitForJob(job.id as string);
    expect(done.status).toBe('cancelled');
    expect((await fetch(`${base}/api/exports/${job.id}/file`)).status).toBe(404);
  });

  test('refuses to export anything but the latest processed version', async () => {
    for (const version of [99, 0]) {
      const res = await post(`/api/projects/${projectId}/export`, JSON.stringify({ renderVersion: version, scene }), { 'content-type': 'application/json' });
      expect(res.status).toBe(409);
      expect((await json(res)).error).toMatch(/still being processed/);
    }
  });

  test('a render and an artwork upload at the same time do not overwrite each other', async () => {
    const before = await json(await fetch(`${base}/api/projects/${projectId}`));
    const canvas = createCanvas(640, 480);
    canvas.getContext('2d').fillRect(0, 0, 640, 480);
    const [renderRes, artRes] = await Promise.all([
      post(`/api/projects/${projectId}/render`, JSON.stringify({ speakers: SPEAKERS, segments: SEGMENTS }), { 'content-type': 'application/json' }),
      fetch(`${base}/api/projects/${projectId}/artwork`, { method: 'PUT', body: new Blob([new Uint8Array(canvas.toBuffer('image/png'))]), headers: H }),
    ]);
    expect(renderRes.status).toBe(200);
    expect(artRes.status).toBe(200);
    const after = await json(await fetch(`${base}/api/projects/${projectId}`));
    expect(after.renderVersion).toBe((before.renderVersion as number) + 1);
    expect(after.artwork).toMatchObject({ width: 640, height: 480 });
    expect((await json(renderRes)).version).toBe(after.renderVersion);
  });

  test('produces a verified 1080x1920 H.264/AAC MP4 in sync with the audio', async () => {
    const { renderVersion } = await json(await fetch(`${base}/api/projects/${projectId}`));
    const start = await json(await post(`/api/projects/${projectId}/export`, JSON.stringify({ renderVersion, scene }), { 'content-type': 'application/json' }));
    expect(start.totalFrames).toBe(690);
    const job = await waitForJob(start.id as string);
    expect(job).toMatchObject({ status: 'done', framesDone: 690, error: null });
    const file = await fetch(`${base}/api/exports/${start.id}/file`);
    expect(file.headers.get('content-disposition')).toMatch(/conversation-portrait\.mp4/);
    const mp4 = join(dir, 'export.mp4');
    writeFileSync(mp4, Buffer.from(await file.arrayBuffer()));
    const meta = JSON.parse(readFileSync(join(dir, 'fixture', 'conversation.json'), 'utf8'));
    const report = await verifyExport(mp4, optionsFromFixture(meta));
    for (const c of report.checks) expect.soft(c.pass, `${c.name}: ${c.detail}`).toBe(true);
    expect(report.pass).toBe(true);

    // Negative control: shift the audio by 250 ms; the sync check must fail.
    const shifted = join(dir, 'shifted.mp4');
    await ffmpeg(['-y', '-i', mp4, '-itsoffset', '0.25', '-i', mp4, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-t', '23', shifted]);
    expect(existsSync(shifted)).toBe(true);
    const bad = await verifyExport(shifted, optionsFromFixture(meta));
    expect(bad.checks.filter((c) => c.name.startsWith('A/V sync')).some((c) => !c.pass)).toBe(true);
  });
});
