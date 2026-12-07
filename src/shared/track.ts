// The audible track: edit list, then speed, then radio effect. The editor
// preview, the browser export and the server export all follow these steps.
import type { ClipRange } from './edits.ts';
import { finish, radioMix, radioSteps, type RadioSettings } from './radio.ts';
import { renderEdit } from './render-edit.ts';
import { DEFAULT_SPEED, speedSteps, type SpeedSettings } from './speed.ts';
import { buildVisualData, type VisualData } from './visual.ts';
import { INT16_SCALE, type Pcm16 } from './wav.ts';

/** Blend of the original and the radio version; `mix` is the radio share (0..1). */
export function mixTracks(dry: Pcm16, wet: Pcm16, mix: number): Pcm16 {
  if (mix <= 0) return dry;
  if (mix >= 1) return wet;
  return { sampleRate: dry.sampleRate, channels: dry.channels.map((d, c) => d.map((v, i) => Math.round(v + (wet.channels[c][i] - v) * mix))) };
}

export function analyseTrack(track: Pcm16): VisualData {
  const [left, right] = track.channels;
  const mono = right ? (i: number): number => (left[i] + right[i]) / (2 * INT16_SCALE) : (i: number): number => left[i] / INT16_SCALE;
  return buildVisualData(mono, left.length);
}

export function renderTrack(source: Pcm16, clips: readonly ClipRange[], radio: RadioSettings, speed: SpeedSettings = DEFAULT_SPEED): Pcm16 {
  return finish(trackSteps(source, clips, radio, speed));
}

/** renderTrack in short steps, so the local server stays responsive in between. */
export function* trackSteps(source: Pcm16, clips: readonly ClipRange[], radio: RadioSettings, speed: SpeedSettings = DEFAULT_SPEED): Generator<void, Pcm16> {
  const dry = yield* speedSteps(renderEdit(source, clips), speed);
  if (!radio.enabled) return dry;
  yield;
  const wet = yield* radioSteps(dry);
  yield;
  return mixTracks(dry, wet, radioMix(radio));
}
