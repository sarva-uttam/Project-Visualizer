// Builds FFmpeg audio filter chains for each speaker's settings.
import { PRESET_SPECS, computeVoiceShift, isProcessed, type Speaker, type VoiceShift } from '../../src/shared/speakers.ts';

const f = (v: number): string => Number(v.toFixed(6)).toString();

/** Compressor threshold sits a few dB above the speaker's average speech level. */
const BROADCAST_THRESHOLD_OFFSET_DB = 4;
const BROADCAST_THRESHOLD_RANGE_DB: readonly [number, number] = [-40, -6];

/**
 * Restrained "radio presenter" chain: rumble cut, slight mud cut, gentle
 * presence and air lift, 2.5:1 compression and de-essing. Level is matched to
 * the original afterwards, so this shapes tone and dynamics, not loudness.
 */
export function broadcastChain(speechLevelDb: number): string[] {
  const [lo, hi] = BROADCAST_THRESHOLD_RANGE_DB;
  const thresholdDb = Math.min(hi, Math.max(lo, speechLevelDb + BROADCAST_THRESHOLD_OFFSET_DB));
  return [
    'highpass=f=75:p=2',
    'equalizer=f=220:t=q:w=0.9:g=-1.5',
    'equalizer=f=3200:t=q:w=1.0:g=2',
    'highshelf=f=9500:g=1.5',
    `acompressor=threshold=${f(10 ** (thresholdDb / 20))}:ratio=2.5:attack=8:release=160:knee=2.8:makeup=1`,
    'deesser=i=0.4:m=0.5:f=0.55:s=o',
  ];
}

/**
 * Pitch and formant change with unchanged timing:
 * 1) resample by the formant ratio (shifts pitch + formants, changes speed),
 * 2) rubberband restores the original speed and sets the remaining pitch
 *    change while preserving the (already shifted) formants.
 */
export function voiceShiftChain(shift: VoiceShift, sampleRate: number, highpassHz: number): string[] {
  const chain: string[] = [];
  const fr = shift.formantRatio;
  if (Math.abs(fr - 1) > 1e-4) chain.push(`asetrate=${f(sampleRate * fr)}`, `aresample=${sampleRate}`);
  const tempo = 1 / fr;
  const pitch = shift.pitchRatio / fr;
  if (Math.abs(tempo - 1) > 1e-4 || Math.abs(pitch - 1) > 1e-4) {
    chain.push(`rubberband=tempo=${f(tempo)}:pitch=${f(pitch)}:formant=preserved:pitchq=quality:channels=together`);
  }
  chain.push(`highpass=f=${highpassHz}`);
  return chain;
}

export interface ChainContext {
  readonly f0: number | null;
  readonly speechLevelDb: number;
  readonly sampleRate: number;
}

export interface SpeakerPlan {
  readonly filter: string | null;
  readonly shift: VoiceShift | null;
}

export function planSpeaker(speaker: Speaker, ctx: ChainContext): SpeakerPlan {
  if (!isProcessed(speaker)) return { filter: null, shift: null };
  if (speaker.role === 'host') return { filter: broadcastChain(ctx.speechLevelDb).join(','), shift: null };
  const shift = computeVoiceShift(speaker.preset, speaker.intensity, ctx.f0);
  return { filter: voiceShiftChain(shift, ctx.sampleRate, PRESET_SPECS[speaker.preset].highpassHz).join(','), shift };
}
