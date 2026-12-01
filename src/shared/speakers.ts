// Speakers and their voice settings, plus the mapping from a guest preset to
// concrete (modest) pitch and formant changes.
import { clamp } from './segments.ts';

export type VoicePreset = 'man' | 'woman' | 'child';
export const VOICE_PRESETS: readonly VoicePreset[] = ['man', 'woman', 'child'];

export interface HostSpeaker {
  readonly id: 'host';
  readonly role: 'host';
  readonly name: string;
  readonly broadcast: boolean;
  readonly bypass: boolean;
}

export interface GuestSpeaker {
  readonly id: string;
  readonly role: 'guest';
  readonly name: string;
  readonly preset: VoicePreset;
  /** 0..1 — scales the pitch/formant change. */
  readonly intensity: number;
  readonly bypass: boolean;
}

export type Speaker = HostSpeaker | GuestSpeaker;

export const HOST_ID = 'host';
export const DEFAULT_INTENSITY = 0.6;

export function defaultSpeakers(): Speaker[] {
  return [
    { id: HOST_ID, role: 'host', name: 'Host', broadcast: true, bypass: false },
    { id: 'guest-1', role: 'guest', name: 'Guest 1', preset: 'woman', intensity: DEFAULT_INTENSITY, bypass: false },
  ];
}

export function newGuest(id: string, index: number): GuestSpeaker {
  return { id, role: 'guest', name: `Guest ${index}`, preset: 'man', intensity: DEFAULT_INTENSITY, bypass: false };
}

/** True when the speaker's turns will be changed at all. */
export function isProcessed(speaker: Speaker): boolean {
  if (speaker.bypass) return false;
  return speaker.role === 'host' ? speaker.broadcast : speaker.intensity > 0;
}

interface PresetSpec {
  /** Typical speaking pitch the preset moves toward. */
  readonly targetHz: number;
  /** Largest pitch change at full intensity, in semitones. Keeps results believable. */
  readonly maxShiftSt: number;
  /** Fraction of the pitch change applied to formants (vocal-tract size). */
  readonly formantFollow: number;
  /** Used when no pitch could be detected for the speaker. */
  readonly fallbackShiftSt: number;
  readonly highpassHz: number;
}

export const PRESET_SPECS: Readonly<Record<VoicePreset, PresetSpec>> = {
  man: { targetHz: 115, maxShiftSt: 4, formantFollow: 0.5, fallbackShiftSt: -2.5, highpassHz: 70 },
  woman: { targetHz: 205, maxShiftSt: 5, formantFollow: 0.5, fallbackShiftSt: 3, highpassHz: 90 },
  // Child stays gentle: small range, slightly stronger formant move for size cue.
  child: { targetHz: 245, maxShiftSt: 4.5, formantFollow: 0.55, fallbackShiftSt: 3.5, highpassHz: 110 },
};

export const FORMANT_RATIO_MIN = 0.9;
export const FORMANT_RATIO_MAX = 1.12;

export interface VoiceShift {
  readonly pitchSemitones: number;
  readonly pitchRatio: number;
  readonly formantRatio: number;
}

/**
 * Pitch moves from the speaker's detected median pitch toward the preset's
 * target, limited to a modest range and scaled by intensity. Formants follow
 * part of the way so the voice sounds like a different-sized speaker rather
 * than a sped-up recording.
 */
export function computeVoiceShift(preset: VoicePreset, intensity: number, sourceF0: number | null): VoiceShift {
  const spec = PRESET_SPECS[preset];
  const amount = clamp(intensity, 0, 1);
  const wanted = sourceF0 && sourceF0 > 0 ? 12 * Math.log2(spec.targetHz / sourceF0) : spec.fallbackShiftSt;
  const pitchSemitones = clamp(wanted, -spec.maxShiftSt, spec.maxShiftSt) * amount;
  const formantRatio = clamp(2 ** ((pitchSemitones * spec.formantFollow) / 12), FORMANT_RATIO_MIN, FORMANT_RATIO_MAX);
  return { pitchSemitones, pitchRatio: 2 ** (pitchSemitones / 12), formantRatio };
}

/** Validates untrusted speaker data (e.g. from an HTTP request). */
export function parseSpeakers(input: unknown): Speaker[] {
  if (!Array.isArray(input)) throw new Error('speakers must be an array');
  const speakers = input.map((raw, i): Speaker => {
    const s = raw as Record<string, unknown>;
    const name = typeof s?.name === 'string' ? s.name.slice(0, 80) : '';
    if (typeof s?.id !== 'string' || typeof s.bypass !== 'boolean') throw new Error(`speaker ${i} is malformed`);
    if (s.role === 'host') {
      if (typeof s.broadcast !== 'boolean') throw new Error('host.broadcast must be boolean');
      return { id: HOST_ID, role: 'host', name, broadcast: s.broadcast, bypass: s.bypass };
    }
    if (s.role !== 'guest') throw new Error(`speaker ${i} has unknown role`);
    if (!VOICE_PRESETS.includes(s.preset as VoicePreset)) throw new Error(`speaker ${i} has unknown preset`);
    if (typeof s.intensity !== 'number' || !Number.isFinite(s.intensity)) throw new Error(`speaker ${i} intensity invalid`);
    return {
      id: s.id,
      role: 'guest',
      name,
      preset: s.preset as VoicePreset,
      intensity: clamp(s.intensity, 0, 1),
      bypass: s.bypass,
    };
  });
  if (speakers.filter((s) => s.role === 'host').length !== 1) throw new Error('exactly one host is required');
  return speakers;
}
