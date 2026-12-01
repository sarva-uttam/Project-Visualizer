import { describe, expect, test } from 'vitest';
import {
  FORMANT_RATIO_MAX,
  FORMANT_RATIO_MIN,
  PRESET_SPECS,
  computeVoiceShift,
  defaultSpeakers,
  isProcessed,
  parseSpeakers,
  type GuestSpeaker,
} from '../src/shared/speakers.ts';
import { broadcastChain, planSpeaker, voiceShiftChain } from '../server/audio/filters.ts';

const guest = (over: Partial<GuestSpeaker> = {}): GuestSpeaker => ({
  id: 'g', role: 'guest', name: 'G', preset: 'woman', intensity: 1, bypass: false, ...over,
});

describe('computeVoiceShift', () => {
  test('moves pitch toward the preset target', () => {
    expect(computeVoiceShift('woman', 1, 120).pitchSemitones).toBeGreaterThan(0);
    expect(computeVoiceShift('man', 1, 200).pitchSemitones).toBeLessThan(0);
  });

  test('never exceeds the preset maximum, even for far-away voices', () => {
    for (const preset of ['man', 'woman', 'child'] as const) {
      for (const f0 of [70, 110, 180, 260, 380]) {
        const s = computeVoiceShift(preset, 1, f0);
        expect(Math.abs(s.pitchSemitones)).toBeLessThanOrEqual(PRESET_SPECS[preset].maxShiftSt + 1e-9);
        expect(s.formantRatio).toBeGreaterThanOrEqual(FORMANT_RATIO_MIN);
        expect(s.formantRatio).toBeLessThanOrEqual(FORMANT_RATIO_MAX);
      }
    }
  });

  test('child preset is gentler than 5 semitones', () => {
    expect(PRESET_SPECS.child.maxShiftSt).toBeLessThan(5);
    expect(computeVoiceShift('child', 1, 100).pitchSemitones).toBeLessThanOrEqual(4.5);
  });

  test('intensity scales the change and 0 means no change', () => {
    const full = computeVoiceShift('woman', 1, 120).pitchSemitones;
    expect(computeVoiceShift('woman', 0.5, 120).pitchSemitones).toBeCloseTo(full / 2, 6);
    expect(computeVoiceShift('woman', 0, 120)).toMatchObject({ pitchSemitones: 0, pitchRatio: 1, formantRatio: 1 });
  });

  test('a voice already at the target barely changes', () => {
    expect(Math.abs(computeVoiceShift('woman', 1, 205).pitchSemitones)).toBeLessThan(0.01);
  });

  test('falls back to a modest default when no pitch was detected', () => {
    expect(computeVoiceShift('man', 1, null).pitchSemitones).toBe(PRESET_SPECS.man.fallbackShiftSt);
  });
});

describe('isProcessed / parseSpeakers', () => {
  test('bypass and zero intensity mean original voice', () => {
    expect(isProcessed(guest({ bypass: true }))).toBe(false);
    expect(isProcessed(guest({ intensity: 0 }))).toBe(false);
    expect(isProcessed({ id: 'host', role: 'host', name: 'H', broadcast: false, bypass: false })).toBe(false);
    expect(isProcessed(defaultSpeakers()[0])).toBe(true);
  });

  test('validates speaker payloads', () => {
    expect(parseSpeakers(defaultSpeakers())).toHaveLength(2);
    expect(() => parseSpeakers([guest()])).toThrow(/host/);
    expect(() => parseSpeakers([...defaultSpeakers(), { ...guest(), preset: 'robot' }])).toThrow();
    const clamped = parseSpeakers([...defaultSpeakers(), guest({ intensity: 7 })]);
    expect((clamped[2] as GuestSpeaker).intensity).toBe(1);
  });
});

describe('filter chains', () => {
  test('broadcast chain is restrained: HPF, small EQ moves, gentle compression, de-esser', () => {
    const chain = broadcastChain(-20);
    expect(chain[0]).toMatch(/^highpass/);
    expect(chain.join(',')).toMatch(/acompressor=.*ratio=2\.5/);
    expect(chain.join(',')).toMatch(/deesser/);
    for (const eq of chain.filter((c) => /equalizer|highshelf/.test(c))) {
      expect(Math.abs(Number(/g=(-?[\d.]+)/.exec(eq)![1]))).toBeLessThanOrEqual(2.5);
    }
  });

  test('voice shift keeps timing: tempo exactly undoes the resample', () => {
    const chain = voiceShiftChain({ pitchSemitones: 3, pitchRatio: 2 ** (3 / 12), formantRatio: 1.08 }, 48000, 90);
    const rate = Number(/asetrate=([\d.]+)/.exec(chain.join(','))![1]);
    const tempo = Number(/tempo=([\d.]+)/.exec(chain.join(','))![1]);
    expect((rate / 48000) * tempo).toBeCloseTo(1, 5);
    expect(chain.join(',')).toMatch(/formant=preserved/);
  });

  test('bypassed speakers get no filter', () => {
    expect(planSpeaker(guest({ bypass: true }), { f0: 150, speechLevelDb: -20, sampleRate: 48000 }).filter).toBeNull();
  });
});
