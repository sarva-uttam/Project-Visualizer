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
import { renderTrack } from '../src/shared/track.ts';
import { decodeWav } from '../src/shared/wav.ts';
import { writeFixture } from '../scripts/make-fixture.ts';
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

/** Decodes a file's audio to mono 48 kHz floats. */
async function monoPcm(file: string): Promise<Float32Array> {
  const { stdout } = await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1']);
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength));
}

/** Correlation (1 = same sound) at zero delay. */
function similarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let [dot, ea, eb] = [0, 0, 0];
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    ea += a[i] * a[i];
    eb += b[i] * b[i];
  }
  return dot / Math.sqrt(ea * eb);
}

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
  test('rejects other file types and undecodable data with a clear message', async () => {
    const wrongName = await post('/api/projects?filename=song.wav', mp3);
    expect(wrongName.status).toBe(400);
    expect((await json(wrongName)).error).toMatch(/MP3/);
    const garbage = await post('/api/projects?filename=broken.mp3', new Blob([new Uint8Array(4096).fill(7)]));
    expect(garbage.status).toBe(400);
    expect((await json(garbage)).error).toMatch(/could not be decoded.*not really an MP3/);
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

  test('imports M4A (AAC) and names a codec it cannot decode', async () => {
    const m4a = join(dir, 'clip.m4a');
    await ffmpeg(['-y', '-i', join(dir, 'fixture', 'conversation.mp3'), '-t', '3', '-c:a', 'aac', m4a]);
    const res = await post('/api/projects?filename=clip.m4a', new Blob([readFileSync(m4a)]));
    expect(res.status).toBe(201);
    const meta = await json(res);
    expect(meta.duration).toBeCloseTo(3, 1);
    const wav = await (await fetch(`${base}/api/projects/${meta.id}/original.wav`)).arrayBuffer();
    expect(decodeWav(new Uint8Array(wav)).channels[0].length).toBe(Math.round((meta.duration as number) * 48000));
    // The same file claiming copy-protected audio.
    const bytes = readFileSync(m4a);
    bytes.write('drms', bytes.indexOf('stsd') + 16, 'latin1');
    const locked = await post('/api/projects?filename=locked.m4a', new Blob([bytes]));
    expect(locked.status).toBe(400);
    expect((await json(locked)).error).toMatch(/copy-protected AAC/);
  });
});

describe('projects and artwork', () => {
  test('there is no voice-processing API any more', async () => {
    const res = await post(`/api/projects/${projectId}/render`, JSON.stringify({ speakers: [], segments: [] }), { 'content-type': 'application/json' });
    expect(res.status).toBe(404);
    expect((await fetch(`${base}/api/projects/${projectId}/processed/1`)).status).toBe(404);
  });

  test('a project saved by an older version (with renderVersion) still loads', async () => {
    const file = join(dir, 'data', 'projects', projectId, 'meta.json');
    const meta = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...meta, renderVersion: 7 }));
    const res = await fetch(`${base}/api/projects/${projectId}`);
    expect(res.status).toBe(200);
    const info = await json(res);
    expect(info.id).toBe(projectId);
    expect('renderVersion' in info).toBe(false);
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
  const scene = { background: 'artwork', vignette: 0.85, framing: { zoom: 1.2, offsetX: 0.3, offsetY: 0 } };

  test('rejects a body that is not JSON', async () => {
    const res = await post(`/api/projects/${projectId}/export`, 'not json', { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/JSON/);
  });

  test('rejects an edit list that does not fit the recording', async () => {
    const res = await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene, clips: [{ start: 0, end: 99 * 48000 }] }), { 'content-type': 'application/json' });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/edit list/);
  });

  test('exports the edit and the radio effect: the MP4 sounds like the rendered track, not the original', async () => {
    const clips = [{ start: 0, end: 3 * 48000 }, { start: 8 * 48000, end: 10 * 48000 }];
    const radio = { enabled: true, strength: 100 };
    const start = await json(await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene, clips, radio }), { 'content-type': 'application/json' }));
    expect(start.totalFrames).toBe(150);
    expect(await waitForJob(start.id as string)).toMatchObject({ status: 'done' });
    const mp4 = join(dir, 'edited.mp4');
    writeFileSync(mp4, Buffer.from(await (await fetch(`${base}/api/exports/${start.id}/file`)).arrayBuffer()));
    const exported = await monoPcm(mp4);
    const source = decodeWav(readFileSync(join(dir, 'data', 'projects', projectId, 'original.wav')));
    const wet = renderTrack(source, clips, radio).channels[0];
    const dry = renderTrack(source, clips, { ...radio, enabled: false }).channels[0];
    expect(wet.length).toBe(5 * 48000);
    expect(similarity(exported, wet)).toBeGreaterThan(0.98);
    expect(similarity(exported, dry)).toBeLessThan(similarity(exported, wet) - 0.02);
    expect(similarity(exported.subarray(139200, 148800), wet.subarray(139200, 148800))).toBeGreaterThan(0.95); // around the join
  });

  test('speed: the MP4 gets the new length and sounds like the rendered track', async () => {
    const clips = [{ start: 0, end: 3 * 48000 }, { start: 8 * 48000, end: 11 * 48000 }];
    const radio = { enabled: true, strength: 60 };
    for (const speed of [{ rate: 1.5, preservePitch: true }, { rate: 0.75, preservePitch: false }]) {
      const start = await json(await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene, clips, radio, speed }), { 'content-type': 'application/json' }));
      expect(start.totalFrames).toBe((6 / speed.rate) * 30);
      expect(await waitForJob(start.id as string)).toMatchObject({ status: 'done' });
      const mp4 = join(dir, 'speed.mp4');
      writeFileSync(mp4, Buffer.from(await (await fetch(`${base}/api/exports/${start.id}/file`)).arrayBuffer()));
      const source = decodeWav(readFileSync(join(dir, 'data', 'projects', projectId, 'original.wav')));
      expect(similarity(await monoPcm(mp4), renderTrack(source, clips, radio, speed).channels[0])).toBeGreaterThan(0.98);
    }
  });

  test('background video: loops at its own speed, is framed, stays silent, and survives being replaced mid-export', async () => {
    const put = (body: Uint8Array): Promise<Response> => fetch(`${base}/api/projects/${projectId}/artwork`, { method: 'PUT', body: new Blob([new Uint8Array(body)]), headers: H });
    // 45 frames; brightness counts them on the left half, the right half is the opposite. Loud 3 kHz tone.
    const grey = '40+4*N';
    const make = async (file: string, codec: string[]): Promise<Buffer> => {
      await ffmpeg(['-y', '-f', 'lavfi', '-i', `nullsrc=s=640x360:r=30:d=1.5,format=yuv420p,geq=lum='if(lt(X,320),${grey},255-(${grey}))':cb=128:cr=128`, '-f', 'lavfi', '-i', 'sine=f=3000:d=1.5', '-af', 'volume=8', '-shortest', ...codec, file]);
      return readFileSync(file);
    };
    const videos = { webm: await make(join(dir, 'loop.webm'), ['-c:v', 'libvpx', '-b:v', '4M', '-c:a', 'libopus']), mp4: await make(join(dir, 'loop.mp4'), ['-c:v', 'libx264', '-crf', '10', '-c:a', 'aac']) };
    const clips = [{ start: 0, end: 6 * 48000 }];
    for (const [type, bytes] of Object.entries(videos)) {
      const info = await json(await put(bytes));
      expect(info.artwork, type).toMatchObject({ width: 640, height: 360, frames: 45 });
      const left = { background: 'artwork', vignette: 0, framing: { zoom: 1, offsetX: -1, offsetY: 0 } };
      const start = await json(await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene: left, clips, speed: { rate: 1.5 } }), { 'content-type': 'application/json' }));
      expect((await json(await put(createCanvas(8, 8).toBuffer('image/png')))).artwork).not.toHaveProperty('frames');
      expect(await waitForJob(start.id as string), type).toMatchObject({ status: 'done', totalFrames: 120, error: null });
      const mp4 = join(dir, `looped-${type}.mp4`);
      writeFileSync(mp4, Buffer.from(await (await fetch(`${base}/api/exports/${start.id}/file`)).arrayBuffer()));
      const { stdout } = await ffmpeg(['-i', mp4, '-vf', 'crop=200:200:400:300,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1']);
      const brightness = [...stdout];
      expect(brightness).toHaveLength(120);
      const shown = brightness.map((v) => Math.round(((v * 219) / 255 + 16 - 40) / 4));
      const full = brightness.map((v) => Math.round((v - 40) / 4));
      const expected = Array.from({ length: 120 }, (_v, n) => n % 45);
      const errors = (got: number[]): number => got.filter((v, n) => v !== expected[n]).length;
      expect(Math.min(errors(shown), errors(full)), `${type}: ${shown.join(' ')} | ${full.join(' ')}`).toBe(0);
      // Only the recording is heard: it matches the rendered track, which has no tone in it.
      const source = decodeWav(readFileSync(join(dir, 'data', 'projects', projectId, 'original.wav')));
      expect(similarity(await monoPcm(mp4), renderTrack(source, clips, { enabled: false, strength: 1 }, { rate: 1.5, preservePitch: true }).channels[0])).toBeGreaterThan(0.98);
    }
  });

  test('refuses broken videos, sound-only MP4s and other formats with a clear message', async () => {
    const error = async (body: Uint8Array): Promise<unknown> => {
      const res = await fetch(`${base}/api/projects/${projectId}/artwork`, { method: 'PUT', body: new Blob([new Uint8Array(body)]), headers: H });
      expect(res.status).toBe(400);
      return (await json(res)).error;
    };
    const mp4 = readFileSync(join(dir, 'loop.mp4'));
    expect(await error(mp4.subarray(0, 2000))).toMatch(/could not be read|no picture|empty/);
    const mov = Buffer.from(mp4);
    mov.write('qt  ', 8, 'latin1');
    expect(await error(mov)).toMatch(/MP4 or WebM video/);
    expect(await error(readFileSync(join(dir, 'clip.m4a')))).toMatch(/no picture/);
  });

  test('can be cancelled, leaving no file', async () => {
    const start = await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene }), { 'content-type': 'application/json' });
    expect(start.status).toBe(202);
    const job = await json(start);
    const second = await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene }), { 'content-type': 'application/json' });
    expect(second.status).toBe(409); // one export at a time per project
    await fetch(`${base}/api/exports/${job.id}`, { method: 'DELETE', headers: H });
    const done = await waitForJob(job.id as string);
    expect(done.status).toBe('cancelled');
    expect((await fetch(`${base}/api/exports/${job.id}/file`)).status).toBe(404);
  });

  test('produces a verified 1080x1920 H.264/AAC MP4 in sync with the audio', async () => {
    const start = await json(await post(`/api/projects/${projectId}/export`, JSON.stringify({ scene }), { 'content-type': 'application/json' }));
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

    // The MP4 carries the imported audio unchanged (apart from AAC coding), with no offset.
    const original = await monoPcm(join(dir, 'data', 'projects', projectId, 'original.wav'));
    const exported = await monoPcm(mp4);
    expect(similarity(original, exported)).toBeGreaterThan(0.98);
    const energy = (x: Float32Array): number => x.reduce((sum, v) => sum + v * v, 0);
    expect(Math.abs(10 * Math.log10(energy(exported) / energy(original)))).toBeLessThan(0.5); // same loudness (dB)

    // Negative control: shift the audio by 250 ms; the sync check must fail.
    const shifted = join(dir, 'shifted.mp4');
    await ffmpeg(['-y', '-i', mp4, '-itsoffset', '0.25', '-i', mp4, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-t', '23', shifted]);
    expect(existsSync(shifted)).toBe(true);
    const bad = await verifyExport(shifted, optionsFromFixture(meta));
    expect(bad.checks.filter((c) => c.name.startsWith('A/V sync')).some((c) => !c.pass)).toBe(true);
  });
});
