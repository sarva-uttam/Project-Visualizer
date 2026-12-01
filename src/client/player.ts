// Two audio elements (original + processed) that share one playhead, so you
// can switch between them at the same position while listening.
import type { ListenSource } from './state.ts';

export class Player extends EventTarget {
  private readonly original = new Audio();
  private processed = new Audio();
  private source: ListenSource = 'processed';
  private processedReady = false;
  private loadToken = 0;

  constructor() {
    super();
    this.wire(this.original);
    this.wire(this.processed);
  }

  private wire(el: HTMLAudioElement): void {
    el.preload = 'auto';
    for (const event of ['ended', 'play', 'pause']) el.addEventListener(event, () => this.dispatchEvent(new Event('statechange')));
  }

  private get active(): HTMLAudioElement {
    return this.source === 'processed' && this.processedReady ? this.processed : this.original;
  }

  private get inactive(): HTMLAudioElement {
    return this.active === this.processed ? this.original : this.processed;
  }

  get currentTime(): number {
    return this.active.currentTime;
  }

  get playing(): boolean {
    return !this.active.paused && !this.active.ended;
  }

  get listeningTo(): ListenSource {
    return this.active === this.processed ? 'processed' : 'original';
  }

  loadOriginal(url: string): void {
    this.pause();
    this.loadToken++;
    this.processedReady = false;
    this.processed.removeAttribute('src');
    this.original.src = url;
    this.original.load();
  }

  /**
   * Loads a newly rendered processed file in a separate element and swaps it in
   * only when it is ready. Position and play state are read at swap time, so
   * seeks or pauses made during loading are respected. On failure the current
   * audio keeps playing and the error is reported to the caller.
   */
  async setProcessed(url: string): Promise<void> {
    const token = ++this.loadToken;
    const next = new Audio();
    this.wire(next);
    const loaded = waitFor(next, 'loadedmetadata');
    next.src = url;
    next.load();
    await loaded;
    if (token !== this.loadToken) return; // superseded by a newer load or a new project
    const position = this.currentTime;
    const wasPlaying = this.playing;
    const previous = this.processed;
    this.processed = next;
    this.processedReady = true;
    next.currentTime = position;
    previous.pause();
    if (this.source === 'processed') {
      this.original.pause();
      if (wasPlaying) await next.play().catch(() => undefined);
    }
    previous.removeAttribute('src');
    previous.load();
    this.dispatchEvent(new Event('statechange'));
  }

  async play(): Promise<void> {
    this.inactive.pause();
    await this.active.play();
  }

  pause(): void {
    this.original.pause();
    this.processed.pause();
  }

  async toggle(): Promise<void> {
    if (this.playing) this.pause();
    else await this.play();
  }

  seek(t: number): void {
    this.original.currentTime = t;
    if (this.processedReady) this.processed.currentTime = t;
    this.dispatchEvent(new Event('statechange'));
  }

  async setSource(source: ListenSource): Promise<void> {
    if (source === this.source) return;
    const position = this.currentTime;
    const wasPlaying = this.playing;
    this.pause();
    this.source = source;
    this.active.currentTime = position;
    if (wasPlaying) await this.active.play();
    this.dispatchEvent(new Event('statechange'));
  }
}

function waitFor(el: HTMLMediaElement, event: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const ok = (): void => {
      el.removeEventListener('error', fail);
      resolve();
    };
    const fail = (): void => {
      el.removeEventListener(event, ok);
      reject(new Error('Could not load the processed audio.'));
    };
    el.addEventListener(event, ok, { once: true });
    el.addEventListener('error', fail, { once: true });
  });
}
