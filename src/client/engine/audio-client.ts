// Page side of audio-worker.ts. Keeps the player and the preview supplied with
// the current edit: after every change the worker prepares the audio, its
// radio version and the wave data, and only complete, up-to-date results are
// used, so sound and picture always belong together.
//
// Positions here are samples of the edited timeline and do not depend on the
// speed; the player counts samples of what is heard.
import { editedLength, mergeContiguous, type ClipRange } from '../../shared/edits.ts';
import { radioMix, type RadioSettings } from '../../shared/radio.ts';
import { DEFAULT_SPEED, lengthAtSpeed, type SpeedSettings } from '../../shared/speed.ts';
import type { VisualData } from '../../shared/visual.ts';
import type { Pcm16 } from '../../shared/wav.ts';
import type { Player } from '../player.ts';
import { keepRecent, type ExportJobRequest, type WorkerReply, type WorkerRequest } from './messages.ts';

type Reply<T extends WorkerReply['type']> = Extract<WorkerReply, { type: T }>;

interface ExportListener {
  progress(done: number, total: number): void;
  finish(result: Reply<'export-done'> | Reply<'export-error'>): void;
}

interface Parts {
  readonly dry: Pcm16 | null;
  readonly wet: Pcm16 | null;
  /** Wave data by radio share. */
  readonly visuals: ReadonlyMap<number, VisualData>;
}

const NO_PARTS: Parts = { dry: null, wet: null, visuals: new Map() };

/** `preparing`: the newest edit or speed is not ready yet. `error`: it could not be prepared. */
export interface AudioStatus {
  readonly preparing: boolean;
  readonly error: string | null;
}

export class AudioClient extends EventTarget {
  private readonly worker = new Worker(new URL('./audio-worker.ts', import.meta.url), { type: 'module' });
  private readonly player: Player;
  private readonly exports = new Map<number, ExportListener>();
  private onPeaks: ((peaks: Uint8Array) => void) | null = null;
  private onLoadError: ((err: Error) => void) | null = null;
  private nextJob = 1;
  private revision = 0;
  private editKey = '';
  private clips: readonly ClipRange[] = [];
  private length = 0;
  private sampleRate = 48000;
  private speed: SpeedSettings = DEFAULT_SPEED;
  private radio: RadioSettings = { enabled: false, strength: 50 };
  private position = 0;
  private parts: Parts = NO_PARTS;
  /** The newest edit and speed are in the player. */
  private published = false;
  /** Speed of the track in the player; null while it has none. During a speed change the old track stays. */
  private liveRate: number | null = null;
  private error: string | null = null;
  private shown: VisualData | null = null;
  private requestedMix = -1;

  constructor(player: Player) {
    super();
    this.player = player;
    this.worker.onmessage = (event: MessageEvent<WorkerReply>) => this.onReply(event.data);
    this.worker.onerror = (event) => this.onCrash(`Processing stopped unexpectedly (${event.message || 'the browser may have run out of memory'}). Reload the page and import the recording again.`);
  }

  /** Wave data for the audio that is heard now; null until the first edit is ready. */
  get visual(): VisualData | null {
    return this.shown;
  }

  get status(): AudioStatus {
    return { preparing: this.revision > 0 && !this.published && !this.error, error: this.error };
  }

  /** Hands the recording to the worker and returns its timeline overview. */
  load(source: Pcm16): Promise<Uint8Array> {
    this.editKey = '';
    this.clips = [];
    this.sampleRate = source.sampleRate;
    this.revision++; // replies about the previous recording no longer count
    this.parts = NO_PARTS;
    this.position = 0;
    this.shown = null;
    this.unload();
    return new Promise((resolve, reject) => {
      this.onPeaks = resolve;
      this.onLoadError = reject;
      this.send({ type: 'load', source }, source.channels.map((c) => c.buffer));
    });
  }

  /** Prepares an edit. `position` (samples) is where the playhead goes. Splits alone change nothing audible and are ignored. */
  setEdit(clips: readonly ClipRange[], position: number): void {
    const parts = mergeContiguous(clips);
    if (audibleKey(parts, this.speed) === this.editKey) return;
    this.clips = parts;
    this.length = editedLength(parts);
    this.position = position;
    this.unload();
    this.prepare();
  }

  /** Plays the same edit at another speed. The old version can be heard until the new one is ready, then the same moment carries on. */
  setSpeed(speed: SpeedSettings): void {
    this.speed = speed;
    if (this.clips.length > 0 && audibleKey(this.clips, speed) !== this.editKey) this.prepare();
  }

  setRadio(radio: RadioSettings): void {
    this.radio = radio;
    this.player.setMix(radioMix(radio));
    this.refresh();
  }

  /** Playhead on the edited timeline (samples), also while an edit is being prepared. */
  get playhead(): number {
    if (this.liveRate === null) return this.position;
    const heard = this.player.positionSamples;
    return heard >= lengthAtSpeed(this.length, this.liveRate) ? this.length : Math.min(this.length, heard * this.liveRate);
  }

  /** Playhead in seconds of the finished video: what the waves and the background video follow. */
  get time(): number {
    return this.liveRate === null ? this.position / this.speed.rate / this.sampleRate : this.player.currentTime;
  }

  seek(samples: number): void {
    this.position = samples;
    if (this.liveRate !== null) this.player.seek(lengthAtSpeed(samples, this.liveRate));
  }

  export(request: Omit<ExportJobRequest, 'type' | 'job'>, listener: ExportListener): () => void {
    const job = this.nextJob++;
    this.exports.set(job, listener);
    this.send({ type: 'export', job, ...request }, [request.artwork, request.trademark].filter((b): b is ImageBitmap => b !== null));
    return () => this.send({ type: 'cancel-export', job });
  }

  private unload(): void {
    this.published = false;
    this.liveRate = null;
    this.player.setTrack(null);
  }

  private prepare(): void {
    this.editKey = audibleKey(this.clips, this.speed);
    this.revision++;
    this.parts = NO_PARTS;
    this.published = false;
    this.error = null;
    this.requestedMix = -1;
    this.send({ type: 'render', revision: this.revision, clips: this.clips, speed: this.speed, radio: this.radio });
    this.changed();
  }

  private send(request: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(request, transfer);
  }

  private onReply(reply: WorkerReply): void {
    switch (reply.type) {
      case 'peaks':
        this.onPeaks?.(reply.peaks);
        return;
      case 'export-progress':
        this.exports.get(reply.job)?.progress(reply.done, reply.total);
        return;
      case 'export-done':
      case 'export-error':
        this.exports.get(reply.job)?.finish(reply);
        this.exports.delete(reply.job);
        return;
    }
    if (reply.revision !== this.revision) return; // an older edit
    if (reply.type === 'render-error') this.error = `This edit could not be prepared: ${reply.error}`;
    else if (reply.type === 'visual') this.parts = { ...this.parts, visuals: new Map(keepRecent([...this.parts.visuals, [reply.mix, reply.visual] as const])) };
    else this.parts = { ...this.parts, [reply.type]: reply.audio };
    if (reply.type === 'wet' && this.published) this.player.setWet(reply.audio);
    this.refresh();
    this.changed();
  }

  /** Publishes the edit once everything needed for the current mode is there, and keeps the waves on the mode being heard. */
  private refresh(): void {
    const { dry, wet, visuals } = this.parts;
    const heardMix = radioMix(this.radio);
    const visual = visuals.get(heardMix);
    if (!this.published) {
      if (!dry || !visual || (this.radio.enabled && !wet)) {
        this.requestVisual(heardMix);
        return;
      }
      const position = this.playhead; // still measured on the old track
      const stretch = (this.liveRate ?? this.speed.rate) / this.speed.rate;
      this.published = true;
      this.liveRate = this.speed.rate;
      this.player.setMix(heardMix);
      this.player.swapTrack({ dry, wet }, lengthAtSpeed(position, this.liveRate), stretch);
    }
    if (visual) this.shown = visual;
    else this.requestVisual(heardMix);
  }

  private requestVisual(mix: number): void {
    if (!this.parts.wet || mix === this.requestedMix || this.parts.visuals.has(mix)) return;
    this.requestedMix = mix;
    this.send({ type: 'analyse', revision: this.revision, radio: this.radio });
  }

  private onCrash(text: string): void {
    this.error = text;
    this.onLoadError?.(new Error(text));
    for (const [job, listener] of this.exports) listener.finish({ type: 'export-error', job, error: text, cancelled: false });
    this.exports.clear();
    this.changed();
  }

  private changed(): void {
    this.dispatchEvent(new Event('statechange'));
  }
}

/** Two settings with the same key sound the same. Preserve pitch makes no difference at 1×. */
function audibleKey(clips: readonly ClipRange[], { rate, preservePitch }: SpeedSettings): string {
  return JSON.stringify([clips, rate, rate === 1 || preservePitch]);
}
