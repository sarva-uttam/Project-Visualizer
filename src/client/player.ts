// Plays the edited recording through Web Audio. The original and the radio
// version play together, sample for sample, and the effect slider only moves
// their volumes, so comparing them never interrupts the passage. The preview
// reads its playhead from here: picture and sound share the audio clock.
import { INT16_SCALE, type Pcm16 } from '../shared/wav.ts';

export interface PlayerTrack {
  readonly dry: Pcm16;
  /** Full-strength radio version; null while it is still being prepared. */
  readonly wet: Pcm16 | null;
}

/** Creates the audio context; tests pass a fake one. */
export type ContextFactory = (sampleRate: number) => AudioContext;

interface Session {
  readonly master: GainNode;
  readonly dry: GainNode;
  readonly wet: GainNode;
  /** Context time at which `offset` (samples) starts. */
  readonly startTime: number;
  readonly offset: number;
  scheduledTo: number;
  readonly sources: Set<AudioBufferSourceNode>;
}

const CHUNK_SECONDS = 2;
const AHEAD_SECONDS = 6; // browsers slow timers down in background tabs
const TICK_MS = 100;
const START_DELAY = 0.04;
const FADE_SECONDS = 0.015;
const RELEASE_MS = 500;
/** Glide of the radio toggle and slider. */
const MIX_SECONDS = 0.04;

export class Player extends EventTarget {
  private readonly createContext: ContextFactory;
  private ctx: AudioContext | null = null;
  private track: PlayerTrack | null = null;
  private session: Session | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private mix = 0;
  /** Playhead while stopped, and the furthest point heard while playing (samples). */
  private position = 0;

  constructor(createContext: ContextFactory = (sampleRate) => new AudioContext({ sampleRate })) {
    super();
    this.createContext = createContext;
  }

  private get length(): number {
    return this.track?.dry.channels[0].length ?? 0;
  }

  private get rate(): number {
    return this.track?.dry.sampleRate ?? 48000;
  }

  get playing(): boolean {
    return this.session !== null;
  }

  /** What is coming out of the speakers right now, in samples of the edited timeline. */
  get positionSamples(): number {
    const { session, ctx } = this;
    if (session && ctx) {
      const heard = session.offset + (ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0) - session.startTime) * this.rate;
      this.position = Math.min(this.length, Math.max(this.position, heard));
    }
    return this.position;
  }

  get currentTime(): number {
    return this.positionSamples / this.rate;
  }

  /** New edit: playback stops and the playhead moves to `position` (samples). */
  setTrack(track: PlayerTrack | null, position = 0): void {
    this.stop();
    this.track = track;
    this.position = Math.max(0, Math.min(this.length, Math.round(position)));
    this.changed();
  }

  /**
   * Same recording at another speed. `position` is the same moment on the new
   * track, which has `stretch` times as many samples. Playback fades over to it
   * without a gap or a repeat.
   */
  swapTrack(track: PlayerTrack, position: number, stretch: number): void {
    const replaced = this.session;
    if (!replaced) {
      this.setTrack(track, position);
      return;
    }
    this.track = track;
    this.position = Math.max(0, Math.min(this.length, Math.round(position)));
    this.start(replaced, stretch);
    this.changed();
  }

  /** The radio version of the current edit is ready; playback carries on without a break. */
  setWet(wet: Pcm16): void {
    if (!this.track) return;
    this.track = { ...this.track, wet };
    if (this.session) this.start(this.session);
  }

  /** Share of the radio version, 0..1. */
  setMix(mix: number): void {
    this.mix = mix;
    if (!this.session || !this.ctx) return;
    const [dry, wet] = this.gains();
    glide(this.session.dry.gain, dry, this.ctx.currentTime);
    glide(this.session.wet.gain, wet, this.ctx.currentTime);
  }

  private gains(): [number, number] {
    const wet = this.track?.wet ? this.mix : 0;
    return [1 - wet, wet];
  }

  async play(): Promise<void> {
    if (!this.track || this.session) return;
    this.ctx ??= this.createContext(this.rate);
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (!this.track || this.session) return;
    if (this.position >= this.length) this.position = 0;
    this.start(null);
    this.changed();
  }

  pause(): void {
    if (!this.session) return;
    this.position = this.positionSamples;
    this.stop();
    this.changed();
  }

  async toggle(): Promise<void> {
    if (this.playing) this.pause();
    else await this.play();
  }

  seek(samples: number): void {
    const target = Math.max(0, Math.min(this.length, Math.round(samples)));
    const carryOn = this.playing && target < this.length;
    this.stop();
    this.position = target;
    if (carryOn) this.start(null);
    this.changed();
  }

  /** Starts a session at the playhead, or exactly in step with `replaced`, fading over from it. */
  private start(replaced: Session | null, stretch = 1): void {
    const ctx = this.ctx!;
    const startTime = Math.ceil((ctx.currentTime + START_DELAY) * this.rate) / this.rate;
    const offset = replaced ? Math.max(0, Math.round((replaced.offset + (startTime - replaced.startTime) * this.rate) * stretch)) : Math.round(this.position);
    const [master, dry, wet] = [ctx.createGain(), ctx.createGain(), ctx.createGain()];
    [dry.gain.value, wet.gain.value] = this.gains();
    dry.connect(master);
    wet.connect(master);
    master.connect(ctx.destination);
    master.gain.setValueAtTime(0, startTime);
    master.gain.linearRampToValueAtTime(1, startTime + FADE_SECONDS);
    if (replaced) release(replaced, startTime);
    this.session = { master, dry, wet, startTime, offset, scheduledTo: offset, sources: new Set() };
    this.schedule(this.session);
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
  }

  private stop(): void {
    if (this.session && this.ctx) release(this.session, this.ctx.currentTime);
    this.session = null;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    if (!this.session) return;
    if (this.positionSamples >= this.length) {
      this.stop();
      this.changed();
    } else this.schedule(this.session);
  }

  /** Queues the next chunks; each starts on the exact sample where the previous one ends. */
  private schedule(session: Session): void {
    const { dry, wet } = this.track!;
    const horizon = session.offset + (this.ctx!.currentTime + AHEAD_SECONDS - session.startTime) * this.rate;
    while (session.scheduledTo < Math.min(this.length, horizon)) {
      const from = session.scheduledTo;
      const to = Math.min(this.length, from + CHUNK_SECONDS * this.rate);
      const when = session.startTime + (from - session.offset) / this.rate;
      this.queue(session, dry, session.dry, from, to, when);
      if (wet) this.queue(session, wet, session.wet, from, to, when);
      session.scheduledTo = to;
    }
  }

  private queue(session: Session, audio: Pcm16, target: GainNode, from: number, to: number, when: number): void {
    const ctx = this.ctx!;
    const buffer = ctx.createBuffer(audio.channels.length, to - from, this.rate);
    audio.channels.forEach((ch, c) => {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) data[i] = ch[from + i] / INT16_SCALE;
    });
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(target);
    node.onended = () => {
      session.sources.delete(node);
      node.disconnect();
    };
    session.sources.add(node);
    node.start(when);
  }

  private changed(): void {
    this.dispatchEvent(new Event('statechange'));
  }
}

function glide(param: AudioParam, target: number, now: number): void {
  const current = param.value;
  param.cancelScheduledValues(now);
  param.setValueAtTime(current, now);
  param.linearRampToValueAtTime(target, now + MIX_SECONDS);
}

/** Fades a session out from `when` and stops its sources. */
function release(session: Session, when: number): void {
  const { gain } = session.master;
  const current = gain.value;
  gain.cancelScheduledValues(when);
  gain.setValueAtTime(current, when);
  gain.linearRampToValueAtTime(0, when + FADE_SECONDS);
  for (const source of session.sources) source.stop(when + FADE_SECONDS + 0.005);
  setTimeout(() => session.master.disconnect(), RELEASE_MS);
}
