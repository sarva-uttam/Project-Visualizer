// One audio element playing the imported MP3 (decoded to WAV). The preview
// reads its playhead from here, so picture and sound share one clock.

/** Creates a media element; tests pass a fake one. */
export type AudioFactory = () => HTMLAudioElement;

export class Player extends EventTarget {
  private readonly audio: HTMLAudioElement;

  constructor(createAudio: AudioFactory = () => new Audio()) {
    super();
    this.audio = createAudio();
    this.audio.preload = 'auto';
    for (const event of ['ended', 'play', 'pause']) this.audio.addEventListener(event, () => this.dispatchEvent(new Event('statechange')));
  }

  get currentTime(): number {
    return this.audio.currentTime;
  }

  /**
   * Playhead for drawing: exactly the element's currentTime, kept inside the
   * track. It is never advanced by a timer or animation frame, so pause
   * freezes it, seeking jumps it, playback speed is followed by the media
   * clock itself, and it stops at the end.
   */
  get displayTime(): number {
    const t = this.audio.currentTime;
    const d = this.audio.duration;
    const end = Number.isFinite(d) && d > 0 ? d : Infinity;
    return Math.max(0, Math.min(end, Number.isFinite(t) ? t : 0));
  }

  get playing(): boolean {
    return !this.audio.paused && !this.audio.ended;
  }

  load(url: string): void {
    this.pause();
    this.audio.src = url;
    this.audio.load();
  }

  async play(): Promise<void> {
    await this.audio.play();
  }

  pause(): void {
    this.audio.pause();
  }

  async toggle(): Promise<void> {
    if (this.playing) this.pause();
    else await this.play();
  }

  seek(t: number): void {
    this.audio.currentTime = t;
    this.dispatchEvent(new Event('statechange'));
  }
}
