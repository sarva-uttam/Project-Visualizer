// Generates a deterministic synthetic "conversation" MP3 plus a JSON file with
// the ground-truth turn times. Voices are formant-filtered glottal pulse trains
// with known fundamental frequencies, so tests can measure pitch changes.
//
// Usage: node scripts/make-fixture.ts [outDir]   (default: fixtures/)
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { encodeWav16 } from '../src/shared/wav.ts';
import { ffmpeg } from '../server/ffmpeg.ts';

const SAMPLE_RATE = 48000;

interface VoiceSpec {
  readonly f0: number;
  readonly formantScale: number;
  readonly rmsDb: number;
}

export const FIXTURE_VOICES: Readonly<Record<'host' | 'guestA' | 'guestB', VoiceSpec>> = {
  host: { f0: 115, formantScale: 1.0, rmsDb: -20 },
  guestA: { f0: 195, formantScale: 1.15, rmsDb: -21 },
  guestB: { f0: 140, formantScale: 1.05, rmsDb: -24 },
};

export interface FixtureTurn {
  readonly speaker: 'host' | 'guestA' | 'guestB' | 'overlap';
  readonly start: number;
  readonly end: number;
}

export const FIXTURE_TURNS: readonly FixtureTurn[] = [
  { speaker: 'host', start: 0.5, end: 4.0 },
  { speaker: 'guestA', start: 4.25, end: 7.5 },
  { speaker: 'host', start: 7.75, end: 10.5 },
  // 10.5 – 12.5: deliberate silent pause
  { speaker: 'guestB', start: 12.5, end: 15.5 },
  { speaker: 'guestA', start: 15.75, end: 18.0 },
  { speaker: 'overlap', start: 18.25, end: 19.25 }, // host + guestB at once
  { speaker: 'host', start: 19.5, end: 22.0 },
];
export const FIXTURE_PAUSE = { start: 10.5, end: 12.5 } as const;
export const FIXTURE_DURATION = 23.0;

// Vowel formants (Hz) for an adult male; scaled per voice.
const VOWELS: ReadonlyArray<readonly [number, number, number]> = [
  [730, 1090, 2440],
  [530, 1840, 2480],
  [270, 2290, 3010],
  [570, 840, 2410],
  [300, 870, 2240],
];
const BANDWIDTHS = [90, 110, 160] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two-pole resonator (formant filter). */
class Resonator {
  private y1 = 0;
  private y2 = 0;
  private b1 = 0;
  private b2 = 0;
  private a0 = 0;
  set(freq: number, bandwidth: number): void {
    const r = Math.exp((-Math.PI * bandwidth) / SAMPLE_RATE);
    this.b1 = 2 * r * Math.cos((2 * Math.PI * freq) / SAMPLE_RATE);
    this.b2 = -r * r;
    this.a0 = 1 - this.b1 - this.b2;
  }
  process(x: number): number {
    const y = this.a0 * x + this.b1 * this.y1 + this.b2 * this.y2;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

interface Syllable {
  readonly s: number;
  readonly e: number;
  readonly v: number;
  readonly fric: boolean;
}

function planSyllables(seconds: number, rand: () => number): Syllable[] {
  const syllables: Syllable[] = [];
  let t = 0.02;
  while (t < seconds - 0.15) {
    const len = 0.14 + rand() * 0.14;
    syllables.push({ s: t, e: Math.min(seconds - 0.02, t + len), v: Math.floor(rand() * VOWELS.length), fric: rand() < 0.25 });
    t += len + (rand() < 0.2 ? 0.12 + rand() * 0.1 : 0.03 + rand() * 0.04);
  }
  return syllables;
}

/** Synthesizes one speaker's speech-like signal for [0, seconds). */
function synthesizeVoice(voice: VoiceSpec, seconds: number, rand: () => number): Float32Array {
  const out = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  const resonators = BANDWIDTHS.map(() => new Resonator());
  let phase = 0;
  let lp = 0;
  for (const syl of planSyllables(seconds, rand)) {
    VOWELS[syl.v].forEach((f, k) => resonators[k].set(f * voice.formantScale, BANDWIDTHS[k] * voice.formantScale));
    const i0 = Math.round(syl.s * SAMPLE_RATE);
    const i1 = Math.round(syl.e * SAMPLE_RATE);
    const fricEnd = syl.fric ? i0 + Math.round(0.07 * SAMPLE_RATE) : i0;
    for (let i = i0; i < i1; i++) {
      const local = (i - i0) / (i1 - i0);
      const intonation = 1 + 0.06 * Math.sin(2 * Math.PI * 0.8 * (i / SAMPLE_RATE)) - 0.04 * local;
      phase += (voice.f0 * intonation * (1 + (rand() - 0.5) * 0.004)) / SAMPLE_RATE;
      if (phase >= 1) phase -= 1;
      lp += 0.25 * (1 - 2 * phase - lp); // softened sawtooth glottal source
      let s = 0;
      for (const r of resonators) s += r.process(lp);
      const attack = Math.min(1, (i - i0) / (0.02 * SAMPLE_RATE));
      const release = Math.min(1, (i1 - i) / (0.04 * SAMPLE_RATE));
      let sample = s * attack * release;
      if (i < fricEnd) {
        sample = sample * 0.3 + (rand() * 2 - 1) * 0.6 * Math.sin((Math.PI * (i - i0)) / (fricEnd - i0));
      }
      out[i] = sample;
    }
  }
  return normalizeRms(highPass(out), voice.rmsDb);
}

function highPass(x: Float32Array): Float32Array {
  const y = new Float32Array(x.length);
  let prevIn = 0;
  let prevOut = 0;
  for (let i = 0; i < x.length; i++) {
    prevOut = x[i] - prevIn + 0.995 * prevOut;
    prevIn = x[i];
    y[i] = prevOut;
  }
  return y;
}

function normalizeRms(x: Float32Array, targetDb: number): Float32Array {
  let sum = 0;
  let count = 0;
  for (const v of x) {
    if (Math.abs(v) > 1e-6) {
      sum += v * v;
      count++;
    }
  }
  const rms = Math.sqrt(sum / Math.max(1, count));
  const gain = rms > 0 ? 10 ** (targetDb / 20) / rms : 0;
  return x.map((v) => v * gain);
}

export function synthesizeConversation(): Float32Array {
  const total = new Float32Array(Math.round(FIXTURE_DURATION * SAMPLE_RATE));
  const rand = mulberry32(20261201);
  const place = (voice: VoiceSpec, start: number, end: number): void => {
    const sig = synthesizeVoice(voice, end - start, rand);
    const offset = Math.round(start * SAMPLE_RATE);
    for (let i = 0; i < sig.length && offset + i < total.length; i++) total[offset + i] += sig[i];
  };
  for (const turn of FIXTURE_TURNS) {
    if (turn.speaker === 'overlap') {
      place(FIXTURE_VOICES.host, turn.start, turn.end);
      place(FIXTURE_VOICES.guestB, turn.start, turn.end);
    } else {
      place(FIXTURE_VOICES[turn.speaker], turn.start, turn.end);
    }
  }
  return total;
}

export async function writeFixture(outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const tmpWav = join(tmpdir(), `fixture-${process.pid}-${Date.now()}.wav`);
  writeFileSync(tmpWav, encodeWav16({ sampleRate: SAMPLE_RATE, channels: [synthesizeConversation()] }));
  const mp3 = join(outDir, 'conversation.mp3');
  try {
    await ffmpeg(['-y', '-i', tmpWav, '-c:a', 'libmp3lame', '-b:a', '128k', mp3]);
  } finally {
    rmSync(tmpWav, { force: true });
  }
  const meta = {
    description: 'Synthetic conversation: host 115 Hz, guestA 195 Hz, guestB 140 Hz, 2 s pause, 1 s overlap',
    sampleRate: SAMPLE_RATE,
    duration: FIXTURE_DURATION,
    f0: { host: FIXTURE_VOICES.host.f0, guestA: FIXTURE_VOICES.guestA.f0, guestB: FIXTURE_VOICES.guestB.f0 },
    turns: FIXTURE_TURNS,
    pause: FIXTURE_PAUSE,
  };
  writeFileSync(join(outDir, 'conversation.json'), JSON.stringify(meta, null, 2) + '\n');
  return mp3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFixture(resolve(process.argv[2] ?? 'fixtures'))
    .then((mp3) => process.stdout.write(`Wrote ${mp3} and conversation.json\n`))
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
