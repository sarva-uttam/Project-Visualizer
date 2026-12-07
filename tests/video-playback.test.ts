import { describe, expect, test } from 'vitest';
import { VideoPlayback, type FrameSource } from '../src/client/video-playback.ts';

interface Sample {
  readonly frame: number;
  closed: boolean;
  close(): void;
}

function setup(): { playback: VideoPlayback<Sample>; samples: Sample[]; runs: number[]; active: () => number; errors: unknown[] } {
  const samples: Sample[] = [];
  const runs: number[] = [];
  const errors: unknown[] = [];
  let active = 0;
  const video: FrameSource<Sample> = {
    details: { width: 10, height: 10, frames: 20 },
    close: () => undefined,
    async *frames(from) {
      runs.push(from);
      active++;
      try {
        for (let frame = from; ; frame++) {
          await new Promise((r) => setTimeout(r, 1));
          if (frame === 999) throw new Error('broken');
          const sample: Sample = { frame, closed: false, close: () => void (sample.closed = true) };
          samples.push(sample);
          yield sample;
        }
      } finally {
        active--;
      }
    },
  };
  return { playback: new VideoPlayback(video, (e) => errors.push(e)), samples, runs, active: () => active, errors };
}
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

describe('background video in the preview', () => {
  test('shows exactly the frame asked for, stays on it while paused, and decodes only a few ahead', async () => {
    const { playback, samples } = setup();
    expect(playback.at(3)).toBeNull();
    await settle();
    expect(playback.at(3)?.frame).toBe(3);
    await settle();
    expect(playback.at(3)?.frame).toBe(3);
    expect(samples.length).toBeLessThanOrEqual(7);
  });

  test('plays on without restarting the decoder, and jumps back or far ahead when asked', async () => {
    const { playback, runs } = setup();
    for (let f = 0; f < 30; f++) {
      playback.at(f);
      await new Promise((r) => setTimeout(r, 4));
    }
    expect(runs).toEqual([0]);
    playback.at(2);
    await settle();
    expect(playback.at(2)?.frame).toBe(2);
    playback.at(500);
    await settle();
    expect(playback.at(500)?.frame).toBe(500);
    expect(runs).toEqual([0, 2, 500]);
  });

  test('fast scrubbing runs one decoder at a time and ends on the right frame; nothing leaks', async () => {
    const { playback, samples, active } = setup();
    for (const f of [900, 800, 700, 600, 500, 400]) {
      playback.at(f);
      await Promise.resolve();
      expect(active()).toBeLessThanOrEqual(1);
    }
    await settle();
    expect(playback.at(400)?.frame).toBe(400);
    playback.close();
    await settle();
    expect(samples.every((s) => s.closed)).toBe(true);
    expect(active()).toBe(0);
  });

  test('a decoding error is reported', async () => {
    const { playback, errors } = setup();
    playback.at(998);
    await settle();
    expect(String(errors[0])).toMatch(/broken/);
  });
});
