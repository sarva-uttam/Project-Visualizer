// Web Worker for the browser build: holds the decoded audio, builds waveform
// data and exports the MP4. Everything stays in this tab's memory; nothing is
// sent over the network. The audio is never changed.
import { encodeWav16, mixToMono, type PcmAudio } from '../../shared/wav.ts';
import { buildVisualData, serializeVisual, type VisualData } from '../../shared/visual.ts';
import { exportMp4, ExportCancelled } from './browser-export.ts';
import { loadOverlayFont } from '../overlay-font.ts';
import type { ExportResult, LoadResult, WorkerReply, WorkerRequest } from './messages.ts';

interface Loaded {
  readonly audio: PcmAudio;
  readonly visual: VisualData;
}

const PEAKS_PER_SECOND = 100;

let loaded: Loaded | null = null;
let exportCancelled = false;
let queue: Promise<unknown> = Promise.resolve();

const scope = self as unknown as { postMessage(message: WorkerReply, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null };

function reply(id: number, result: unknown, transfer: Transferable[] = []): void {
  scope.postMessage({ id, kind: 'ok', result }, transfer);
}

function peaksOf(mono: Float32Array, sampleRate: number): Uint8Array {
  const bin = Math.round(sampleRate / PEAKS_PER_SECOND);
  const out = new Uint8Array(Math.ceil(mono.length / bin));
  for (let k = 0; k < out.length; k++) {
    let peak = 0;
    for (let i = k * bin; i < Math.min(mono.length, (k + 1) * bin); i++) peak = Math.max(peak, Math.abs(mono[i]));
    out[k] = Math.min(255, Math.round(peak * 255));
  }
  return out;
}

function load(req: Extract<WorkerRequest, { type: 'load' }>): void {
  const audio: PcmAudio = { sampleRate: req.sampleRate, channels: req.channels };
  const mono = mixToMono(audio.channels);
  const visual = buildVisualData(mono, audio.sampleRate);
  loaded = { audio, visual };
  const wav = encodeWav16(audio).buffer as ArrayBuffer;
  const peaks = peaksOf(mono, audio.sampleRate).buffer as ArrayBuffer;
  const visualBytes = serializeVisual(visual).buffer as ArrayBuffer;
  const result: LoadResult = { wav, peaks, visual: visualBytes };
  reply(req.id, result, [wav, peaks, visualBytes]);
}

async function exportVideo(req: Extract<WorkerRequest, { type: 'export' }>): Promise<void> {
  if (!loaded) throw new Error('Import an MP3 first.');
  exportCancelled = false;
  await loadOverlayFont();
  const mp4 = await exportMp4({
    channels: loaded.audio.channels,
    sampleRate: loaded.audio.sampleRate,
    visual: loaded.visual,
    scene: req.scene,
    artwork: req.artwork,
    trademark: req.trademark,
    hardwareAcceleration: req.hardwareAcceleration,
    onProgress: (done, total) => scope.postMessage({ id: req.id, kind: 'progress', done, total }),
    isCancelled: () => exportCancelled,
  });
  req.artwork?.close();
  req.trademark?.close();
  const result: ExportResult = { mp4 };
  reply(req.id, result, [mp4]);
}

scope.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  const req = event.data;
  if (req.type === 'cancel-export') {
    exportCancelled = true; // handled immediately, not queued behind the export
    reply(req.id, null);
    return;
  }
  const task = async (): Promise<void> => {
    if (req.type === 'load') load(req);
    else await exportVideo(req);
  };
  queue = queue.then(task).catch((err: unknown) => {
    const cancelled = err instanceof ExportCancelled;
    scope.postMessage({ id: req.id, kind: 'error', error: err instanceof Error ? err.message : String(err), cancelled });
  });
};
