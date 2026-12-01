// Local HTTP server: JSON API for import / processing / artwork / export and,
// in production mode, the built web UI from dist/. Binds to 127.0.0.1 only.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createReadStream, existsSync, statSync, type ReadStream } from 'node:fs';
import { join, resolve, extname, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { ProjectStore, UserError, type ProjectMeta } from './project-store.ts';
import { ExportManager } from './video/export.ts';
import { parseSegments } from '../src/shared/segments.ts';
import { parseSpeakers } from '../src/shared/speakers.ts';
import { parseScene } from '../src/shared/scene.ts';

export const MAX_AUDIO_BYTES = Number(process.env.CV_MAX_AUDIO_BYTES ?? 500 * 1024 * 1024);
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const CLIENT_HEADER = 'x-cv-client';
const ALLOWED_HOSTS = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.bin': 'application/octet-stream',
};

export interface AppOptions {
  readonly dataDir: string;
  readonly staticDir: string | null;
}

type Params = Record<string, string>;
type Handler = (req: IncomingMessage, res: ServerResponse, params: Params, url: URL) => Promise<void>;

interface Route {
  readonly method: string;
  readonly pattern: RegExp;
  readonly keys: readonly string[];
  readonly handler: Handler;
}

function route(method: string, path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    '^' + path.replace(/:(\w+)/g, (_m, key: string) => {
      keys.push(key);
      return '([^/]+)';
    }) + '$',
  );
  return { method, pattern, keys, handler };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > limit) {
      reject(new UserError(`File is too large (limit ${Math.round(limit / 1024 / 1024)} MB).`, 413));
      req.resume();
      return;
    }
    let chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return; // keep draining so the 413 response can be delivered
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks = [];
        reject(new UserError(`File is too large (limit ${Math.round(limit / 1024 / 1024)} MB).`, 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!tooLarge) resolveBody(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_JSON_BYTES);
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new UserError('Request body must be a JSON object.');
  }
}

/** Serves a file with HTTP Range support so audio elements can seek. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string, extraHeaders: Record<string, string> = {}): void {
  if (!existsSync(file)) {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }
  const size = statSync(file).size;
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache', ...extraHeaders };
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    streamFile(createReadStream(file, { start, end }), res);
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  streamFile(createReadStream(file), res);
}

/** pipeline() closes the file when the browser aborts (e.g. on seek) and never throws unhandled. */
function streamFile(source: ReadStream, res: ServerResponse): void {
  pipeline(source, res, (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') res.destroy();
  });
}

function publicMeta(meta: ProjectMeta): Record<string, unknown> {
  return {
    id: meta.id,
    filename: meta.filename,
    duration: meta.duration,
    sampleRate: meta.sampleRate,
    channels: meta.channels,
    artwork: meta.artwork ? { version: meta.artwork.version, width: meta.artwork.width, height: meta.artwork.height } : null,
    renderVersion: meta.renderVersion,
  };
}

export function createApp(options: AppOptions): Server {
  const store = new ProjectStore(options.dataDir);
  const exports = new ExportManager();

  const routes: Route[] = [
    route('POST', '/api/projects', async (req, res, _p, url) => {
      const filename = url.searchParams.get('filename') ?? 'audio.mp3';
      if (!/\.mp3$/i.test(filename)) throw new UserError('Please choose an MP3 file (.mp3).');
      const body = await readBody(req, MAX_AUDIO_BYTES);
      if (body.length === 0) throw new UserError('The uploaded file is empty.');
      sendJson(res, 201, publicMeta(await store.create(filename, body)));
    }),
    route('GET', '/api/projects/:id', async (_req, res, p) => {
      sendJson(res, 200, publicMeta(await store.meta(p.id)));
    }),
    route('GET', '/api/projects/:id/original.wav', async (req, res, p) => {
      await store.meta(p.id);
      sendFile(req, res, join(store.dir(p.id), 'original.wav'));
    }),
    route('GET', '/api/projects/:id/peaks', async (_req, res, p) => {
      await store.meta(p.id);
      const peaks = await store.peaks(p.id);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(Buffer.from(peaks));
    }),
    route('POST', '/api/projects/:id/render', async (req, res, p) => {
      const meta = await store.meta(p.id);
      const body = await readJson(req);
      let speakers;
      let segments;
      try {
        speakers = parseSpeakers(body.speakers);
        segments = parseSegments(body.segments, meta.duration);
      } catch (err) {
        throw new UserError(err instanceof Error ? err.message : 'Invalid speakers or segments');
      }
      sendJson(res, 200, await store.render(p.id, speakers, segments));
    }),
    route('GET', '/api/projects/:id/processed/:version', async (req, res, p) => {
      sendFile(req, res, store.renderFiles(p.id, Number(p.version)).wav);
    }),
    route('GET', '/api/projects/:id/visual/:version', async (req, res, p) => {
      sendFile(req, res, store.renderFiles(p.id, Number(p.version)).visual);
    }),
    route('PUT', '/api/projects/:id/artwork', async (req, res, p) => {
      await store.meta(p.id);
      const body = await readBody(req, MAX_IMAGE_BYTES);
      sendJson(res, 200, publicMeta(await store.setArtwork(p.id, body)));
    }),
    route('DELETE', '/api/projects/:id/artwork', async (_req, res, p) => {
      sendJson(res, 200, publicMeta(await store.clearArtwork(p.id)));
    }),
    route('GET', '/api/projects/:id/artwork', async (req, res, p) => {
      const meta = await store.meta(p.id);
      if (!meta.artwork) throw new UserError('No artwork', 404);
      sendFile(req, res, join(store.dir(p.id), meta.artwork.file));
    }),
    route('POST', '/api/projects/:id/export', async (req, res, p) => {
      const meta = await store.meta(p.id);
      const body = await readJson(req);
      if (Number(body.renderVersion) !== meta.renderVersion) {
        throw new UserError('Your latest edits are still being processed. Wait for “Processed audio up to date”, then export again.', 409);
      }
      const files = store.renderFiles(p.id, meta.renderVersion);
      const jobBase = meta.filename.replace(/\.mp3$/i, '') || 'conversation';
      const outFile = join(store.dir(p.id), 'exports', `${jobBase}-${Date.now()}.mp4`);
      try {
        const job = exports.start({
          projectId: p.id,
          audioFile: files.wav,
          visualFile: files.visual,
          artworkFile: meta.artwork ? join(store.dir(p.id), meta.artwork.file) : null,
          scene: parseScene(body.scene),
          duration: meta.duration,
          outFile,
          downloadName: `${jobBase}-portrait.mp4`,
        });
        sendJson(res, 202, job);
      } catch (err) {
        throw new UserError(err instanceof Error ? err.message : String(err), 409);
      }
    }),
    route('GET', '/api/exports/:job', async (_req, res, p) => {
      const job = exports.get(p.job);
      if (!job) throw new UserError('Export not found', 404);
      sendJson(res, 200, job);
    }),
    route('DELETE', '/api/exports/:job', async (_req, res, p) => {
      const job = exports.cancel(p.job);
      if (!job) throw new UserError('Export not found', 404);
      sendJson(res, 200, job);
    }),
    route('GET', '/api/exports/:job/file', async (req, res, p) => {
      const job = exports.get(p.job);
      const file = exports.outFile(p.job);
      if (!job || !file) throw new UserError('The MP4 is not ready.', 404);
      sendFile(req, res, file, { 'content-disposition': `attachment; filename="${job.downloadName}"` });
    }),
  ];

  return createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      const status = err instanceof UserError ? err.status : 500;
      const message = err instanceof UserError ? err.message : 'Something went wrong on the local server. See the terminal for details.';
      if (!(err instanceof UserError)) process.stderr.write(`[server] ${err instanceof Error ? err.stack : String(err)}\n`);
      if (!res.headersSent) sendJson(res, status, { error: message });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS-rebinding guard: only answer requests addressed to localhost.
    if (!ALLOWED_HOSTS.test(req.headers.host ?? '')) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (url.pathname.startsWith('/api/')) {
      // CSRF guard: other websites cannot add this header without a CORS preflight, which we never approve.
      if (method !== 'GET' && req.headers[CLIENT_HEADER] !== '1') {
        sendJson(res, 403, { error: 'Missing client header' });
        return;
      }
      for (const r of routes) {
        const match = r.method === method ? r.pattern.exec(url.pathname) : null;
        if (!match) continue;
        const params: Params = {};
        r.keys.forEach((key, i) => (params[key] = safeDecode(match[i + 1])));
        await r.handler(req, res, params, url);
        return;
      }
      sendJson(res, 404, { error: 'Unknown API route' });
      return;
    }
    serveStatic(req, res, url);
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!options.staticDir) {
      sendJson(res, 404, { error: 'UI not built. Run "npm start" (production) or "npm run dev".' });
      return;
    }
    const root = resolve(options.staticDir);
    const requested = resolve(root, '.' + safeDecode(url.pathname));
    const inside = requested.startsWith(root + sep);
    const file = inside && existsSync(requested) && statSync(requested).isFile() ? requested : join(root, 'index.html');
    sendFile(req, res, file);
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new UserError('Malformed URL', 400);
  }
}

export function startServer(port: number, options: AppOptions): Promise<Server> {
  const server = createApp(options);
  return new Promise((resolveServer, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveServer(server));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 5173);
  const staticDir = process.env.STATIC_DIR === '' ? null : resolve(process.env.STATIC_DIR ?? 'dist');
  startServer(port, { dataDir: process.env.DATA_DIR ?? 'data', staticDir: staticDir && existsSync(staticDir) ? staticDir : null })
    .then(() => process.stdout.write(`Conversation Visualizer running at http://localhost:${port}\n`))
    .catch((err: unknown) => {
      process.stderr.write(`Could not start server: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
