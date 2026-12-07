// Web Worker that holds the imported recording and prepares what you hear and
// see: the edit, its radio version and the data for the waves. In the GitHub
// Pages build it also writes the MP4. Nothing is sent over the network, and
// the recording itself is never changed.
import type { ClipRange } from '../../shared/edits.ts';
import { timelinePeaks } from '../../shared/peaks.ts';
import { radioMix, radioSteps, type RadioSettings } from '../../shared/radio.ts';
import { renderEdit } from '../../shared/render-edit.ts';
import { speedSteps, type SpeedSettings } from '../../shared/speed.ts';
import { analyseTrack, mixTracks, trackSteps } from '../../shared/track.ts';
import type { VisualData } from '../../shared/visual.ts';
import type { Pcm16 } from '../../shared/wav.ts';
import { keepRecent, type ExportJobRequest, type WorkerReply, type WorkerRequest } from './messages.ts';

interface Prepared {
  readonly revision: number;
  readonly dry: Pcm16;
  readonly wet: Pcm16 | null;
}

/** With the effect off its version is prepared a moment later, so several quick edits in a row stay snappy. */
const RADIO_HEAD_START_MS = 500;

let source: Pcm16 | null = null;
let latestRevision = 0;
let latestAnalysis = 0;
let prepared: Prepared | null = null;
let visuals: ReadonlyArray<readonly [number, VisualData]> = [];
const cancelledJobs = new Set<number>();

const scope = self as unknown as { postMessage(message: WorkerReply, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<WorkerRequest>) => void) | null };
const send = (message: WorkerReply, transfer: Transferable[] = []): void => scope.postMessage(message, transfer);
/** Lets waiting messages in, so a newer request can overtake this one. */
const breathe = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sendVisual(p: Prepared, mix: number): void {
  const known = visuals.find(([m]) => m === mix)?.[1];
  const visual = known ?? analyseTrack(mix > 0 && p.wet ? mixTracks(p.dry, p.wet, mix) : p.dry);
  if (!known) visuals = keepRecent([...visuals, [mix, visual] as const]);
  send({ type: 'visual', revision: p.revision, mix, visual });
}

async function whileCurrent<T>(steps: Generator<void, T>, current: () => boolean): Promise<T | null> {
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    await breathe();
    if (!current()) return null;
  }
}

async function render(revision: number, clips: readonly ClipRange[], speed: SpeedSettings, radio: RadioSettings): Promise<void> {
  latestRevision = revision;
  prepared = null;
  visuals = [];
  await breathe();
  if (revision !== latestRevision || !source) return;
  const dry = await whileCurrent(speedSteps(renderEdit(source, clips), speed), () => revision === latestRevision);
  if (!dry) return;
  send({ type: 'dry', revision, audio: dry });
  const dryOnly: Prepared = { revision, dry, wet: null };
  if (!radio.enabled) sendVisual(dryOnly, 0);
  await breathe(radio.enabled ? 0 : RADIO_HEAD_START_MS);
  if (revision !== latestRevision) return;
  const wet = await whileCurrent(radioSteps(dry), () => revision === latestRevision);
  if (!wet) return;
  send({ type: 'wet', revision, audio: wet });
  prepared = { ...dryOnly, wet };
  // The mode being heard comes first, then the other one, so the toggle is ready before it is pressed.
  for (const mix of [radioMix({ ...radio, enabled: true }), 0]) {
    await breathe();
    if (revision !== latestRevision || !prepared) return;
    sendVisual(prepared, mix);
  }
}

async function analyse(revision: number, radio: RadioSettings): Promise<void> {
  const request = ++latestAnalysis;
  await breathe();
  if (request === latestAnalysis && prepared?.revision === revision) sendVisual(prepared, radioMix(radio));
}

async function exportVideo(req: ExportJobRequest): Promise<void> {
  const recording = source; // another one may be opened while the encoder loads
  if (!recording) throw new Error('Import a recording first.');
  const [{ ExportCancelled, exportMp4 }, { loadOverlayFont }] = await Promise.all([import('./browser-export.ts'), import('../overlay-font.ts')]);
  await loadOverlayFont();
  const audio = await whileCurrent(trackSteps(recording, req.clips, req.radio, req.speed), () => !cancelledJobs.has(req.job));
  if (!audio) throw new ExportCancelled();
  const mp4 = await exportMp4({
    audio,
    visual: analyseTrack(audio),
    scene: req.scene,
    artwork: req.artwork,
    video: req.video,
    trademark: req.trademark,
    hardwareAcceleration: req.hardwareAcceleration,
    onProgress: (done, total) => send({ type: 'export-progress', job: req.job, done, total }),
    isCancelled: () => cancelledJobs.has(req.job),
  });
  send({ type: 'export-done', job: req.job, mp4 }, [mp4]);
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function handleExport(req: ExportJobRequest): void {
  exportVideo(req)
    .catch((err: unknown) => send({ type: 'export-error', job: req.job, error: message(err), cancelled: cancelledJobs.has(req.job) }))
    .finally(() => {
      cancelledJobs.delete(req.job);
      req.artwork?.close();
      req.trademark?.close();
    });
}

scope.onmessage = ({ data: req }: MessageEvent<WorkerRequest>): void => {
  switch (req.type) {
    case 'load':
      source = req.source;
      send({ type: 'peaks', peaks: timelinePeaks(source) });
      break;
    case 'render':
    case 'analyse':
      (req.type === 'render' ? render(req.revision, req.clips, req.speed, req.radio) : analyse(req.revision, req.radio)).catch((err: unknown) =>
        send({ type: 'render-error', revision: req.revision, error: message(err) }),
      );
      break;
    case 'export':
      handleExport(req);
      break;
    case 'cancel-export':
      cancelledJobs.add(req.job);
      break;
  }
};
