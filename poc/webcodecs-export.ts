// Proof of concept (not shipped): can a static page produce the required MP4?
// Decodes the fixture MP3, builds waveform data and frames with the SAME shared
// code as the app, encodes H.264 + AAC with WebCodecs via Mediabunny, and
// posts the MP4 plus timings back to the test server that served this page.
import { AudioBufferSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, Quality, canEncodeAudio, canEncodeVideo } from 'mediabunny';
import { buildVisualData } from '../src/shared/visual.ts';
import { composeFrame, drawBase, type DrawContext } from '../src/shared/draw.ts';
import { CANVAS_HEIGHT, CANVAS_WIDTH, DEFAULT_SCENE, FPS } from '../src/shared/scene.ts';
import { mixToMono } from '../src/shared/wav.ts';

const SAMPLE_RATE = 48000;
const params = new URLSearchParams(location.search);
const tag = params.get('b') ?? 'unknown';
const hw = (params.get('hw') ?? 'no-preference') as 'no-preference' | 'prefer-hardware' | 'prefer-software';
const out = document.getElementById('o')!;

interface Report {
  tag: string;
  hw: string;
  ok: boolean;
  error?: string;
  ua: string;
  canAvc?: boolean;
  canAac?: boolean;
  decodedSeconds?: number;
  onsetSeconds?: number;
  decodeMs?: number;
  visualMs?: number;
  encodeMs?: number;
  totalMs?: number;
  mp4Bytes?: number;
  jsHeapPeakMB?: number;
  encoderConfig?: unknown;
}

const report: Report = { tag, hw, ok: false, ua: navigator.userAgent };
let heapPeak = 0;
const sampleHeap = (): void => {
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  if (mem) heapPeak = Math.max(heapPeak, mem.usedJSHeapSize);
};

async function makeArtwork(): Promise<ImageBitmap> {
  const c = new OffscreenCanvas(1600, 1200);
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 1600, 0);
  grad.addColorStop(0, 'hsl(200,80%,45%)');
  grad.addColorStop(1, 'hsl(320,80%,45%)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 1600, 1200);
  g.fillStyle = '#fff';
  g.fillRect(760, 100, 80, 80);
  return createImageBitmap(c);
}

async function run(): Promise<void> {
  const t0 = performance.now();
  report.canAvc = await canEncodeVideo('avc', { width: CANVAS_WIDTH, height: CANVAS_HEIGHT });
  report.canAac = await canEncodeAudio('aac', { numberOfChannels: 1, sampleRate: SAMPLE_RATE });
  if (!report.canAvc || !report.canAac) throw new Error(`Browser cannot encode ${!report.canAvc ? 'H.264' : 'AAC'}`);

  const mp3 = await (await fetch('conversation.mp3')).arrayBuffer();
  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  const decoded = await ctx.decodeAudioData(mp3);
  await ctx.close();
  const channels = Array.from({ length: decoded.numberOfChannels }, (_v, c) => decoded.getChannelData(c));
  report.decodedSeconds = decoded.duration;
  const mono = mixToMono(channels);
  report.onsetSeconds = mono.findIndex((v) => Math.abs(v) > 0.01) / SAMPLE_RATE;
  const t1 = performance.now();
  report.decodeMs = Math.round(t1 - t0);

  const visual = buildVisualData(mono, SAMPLE_RATE);
  const t2 = performance.now();
  report.visualMs = Math.round(t2 - t1);

  const scene = { ...DEFAULT_SCENE, framing: { zoom: 1.2, offsetX: 0.3, offsetY: 0 } };
  const base = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  drawBase(base.getContext('2d') as unknown as DrawContext<ImageBitmap>, scene, await makeArtwork());
  const canvas = new OffscreenCanvas(CANVAS_WIDTH, CANVAS_HEIGHT);
  const frameCtx = canvas.getContext('2d') as unknown as DrawContext<OffscreenCanvas>;

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const quantizer = params.get('q') ? Number(params.get('q')) : undefined;
  const bitrate = Number(params.get('br') ?? 8_000_000);
  const bitrateMode = (params.get('mode') ?? 'variable') as 'variable' | 'constant';
  const video = new CanvasSource(canvas, {
    codec: 'avc',
    quality: new Quality({ bitrate, bitrateMode, quantizer }),
    keyFrameInterval: 2,
    hardwareAcceleration: hw,
    onEncoderConfig: (c) =>
      (report.encoderConfig = { codec: c.codec, hw: c.hardwareAcceleration, bitrate: c.bitrate, bitrateMode: c.bitrateMode, quantizer }),
  });
  const audio = new AudioBufferSource({ codec: 'aac', bitrate: 192_000 });
  output.addVideoTrack(video, { frameRate: FPS });
  output.addAudioTrack(audio);
  await output.start();

  const totalFrames = Math.ceil(decoded.duration * FPS);
  const samplesPerChunk = SAMPLE_RATE; // 1 s of audio per chunk, interleaved with video
  let audioPos = 0;
  for (let n = 0; n < totalFrames; n++) {
    const t = n / FPS;
    while (audioPos < decoded.length && audioPos / SAMPLE_RATE <= t + 1) {
      const len = Math.min(samplesPerChunk, decoded.length - audioPos);
      const chunk = new AudioBuffer({ length: len, numberOfChannels: channels.length, sampleRate: SAMPLE_RATE });
      channels.forEach((ch, c) => chunk.copyToChannel(ch.subarray(audioPos, audioPos + len), c));
      await audio.add(chunk);
      audioPos += len;
    }
    composeFrame(frameCtx, base, scene, visual, t);
    await video.add(t, 1 / FPS);
    if (n % 30 === 0) {
      sampleHeap();
      out.textContent = `frame ${n}/${totalFrames}`;
    }
  }
  await output.finalize();
  const buffer = (output.target as BufferTarget).buffer!;
  const t3 = performance.now();
  report.encodeMs = Math.round(t3 - t2);
  report.totalMs = Math.round(t3 - t0);
  report.mp4Bytes = buffer.byteLength;
  report.jsHeapPeakMB = Math.round(heapPeak / 1e6);
  report.ok = true;
  await fetch(`upload?b=${encodeURIComponent(tag)}`, { method: 'POST', body: buffer });
}

run()
  .catch((err: unknown) => {
    report.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  })
  .finally(async () => {
    out.textContent = JSON.stringify(report, null, 1);
    await fetch(`result?b=${encodeURIComponent(tag)}`, { method: 'POST', body: JSON.stringify(report) });
    out.dataset.done = '1';
  });
