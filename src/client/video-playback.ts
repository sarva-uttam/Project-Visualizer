// Keeps the preview supplied with background-video pictures. There is no
// clock here: the preview asks for the frame that belongs to the playhead, and
// this decodes a few frames ahead of it, also across the point where the video
// starts over. Pausing, seeking and replaying therefore follow the audio.
import type { VideoDetails } from '../shared/background-video.ts';

const AHEAD = 5;
/** Further behind the playhead than this (frames), jumping is better than catching up. */
const MAX_BEHIND = 45;

interface Closable {
  close(): void;
}

/** The part of BackgroundVideo used here; tests pass a fake one. */
export interface FrameSource<S extends Closable> extends Closable {
  readonly details: VideoDetails;
  frames(from: number): AsyncGenerator<S, void>;
}

interface Decoded<S> {
  readonly frame: number;
  readonly sample: S;
}

export class VideoPlayback<S extends Closable> {
  private readonly video: FrameSource<S>;
  private readonly onError: (err: unknown) => void;
  private shown: Decoded<S> | null = null;
  private queue: ReadonlyArray<Decoded<S>> = [];
  /** Each jump starts a new run; only one run decodes at a time. */
  private run = 0;
  /** Newest frame taken from this run (at first: the frame it jumped to), and the next one it will decode. */
  private from = -1;
  private next = -1;
  private started = false;
  private reading: Promise<void> = Promise.resolve();
  private wake: () => void = () => undefined;

  constructor(video: FrameSource<S>, onError: (err: unknown) => void) {
    this.video = video;
    this.onError = onError;
  }

  get details(): VideoDetails {
    return this.video.details;
  }

  /** The picture for this output frame, or the last one shown while it is still being decoded. */
  at(frame: number): S | null {
    if (this.from < 0 || frame < this.from || (this.started && frame > this.next + MAX_BEHIND)) this.jump(frame);
    const due = this.queue.filter((d) => d.frame <= frame);
    if (due.length > 0) {
      due.forEach((d) => this.show(d));
      this.queue = this.queue.slice(due.length);
      this.from = due[due.length - 1].frame;
      this.wake();
    }
    return this.shown?.sample ?? null;
  }

  /** Frame on screen now, -1 = none yet (for tests). */
  get shownFrame(): number {
    return this.shown?.frame ?? -1;
  }

  close(): void {
    this.run++;
    this.clearQueue();
    this.shown?.sample.close();
    this.shown = null;
    this.video.close();
  }

  private show(next: Decoded<S>): void {
    this.shown?.sample.close();
    this.shown = next;
  }

  private clearQueue(): void {
    for (const d of this.queue) d.sample.close();
    this.queue = [];
    this.wake();
  }

  private jump(frame: number): void {
    const run = ++this.run;
    this.clearQueue();
    this.from = this.next = frame;
    this.started = false;
    this.reading = this.reading.then(() => (run === this.run ? this.read(frame, run) : undefined));
  }

  private async read(from: number, run: number): Promise<void> {
    let frame = from;
    try {
      for await (const sample of this.video.frames(from)) {
        if (run !== this.run) {
          // Overtaken by another jump. While scrubbing, an in-between picture is better than none.
          if (this.shown) this.show({ frame, sample });
          else sample.close();
          return;
        }
        this.started = true;
        this.queue = [...this.queue, { frame, sample }];
        this.next = ++frame;
        while (run === this.run && this.queue.length >= AHEAD) await new Promise<void>((resolve) => (this.wake = resolve));
        if (run !== this.run) return;
      }
    } catch (err) {
      if (run === this.run) this.onError(err);
    }
  }
}
