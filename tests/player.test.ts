// The player against a fake audio context whose clock the test moves by hand.
import { afterEach, describe, expect, test } from 'vitest';
import { Player } from '../src/client/player.ts';
import type { Pcm16 } from '../src/shared/wav.ts';

class FakeParam {
  value = 1;
  readonly ramps: Array<readonly [number, number]> = [];
  setValueAtTime(): void {}
  cancelScheduledValues(): void {}
  linearRampToValueAtTime(value: number, when: number): void {
    this.ramps.push([value, when]);
    this.value = value;
  }
}
interface Started {
  readonly when: number;
  readonly data: Float32Array;
  readonly target: FakeGain;
}
class FakeGain {
  readonly gain = new FakeParam();
  connect(): void {}
  disconnect(): void {}
}
class FakeContext {
  currentTime = 5;
  state = 'running';
  outputLatency = 0;
  baseLatency = 0;
  readonly destination = {};
  readonly started: Started[] = [];
  readonly gains: FakeGain[] = [];
  createGain(): FakeGain {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  createBuffer(_channels: number, length: number): { getChannelData(): Float32Array } {
    const data = new Float32Array(length);
    return { getChannelData: () => data };
  }
  createBufferSource(): object {
    const node = {
      buffer: null as { getChannelData(): Float32Array } | null,
      target: null as FakeGain | null,
      connect: (g: FakeGain) => (node.target = g),
      disconnect: () => undefined,
      start: (when: number) => this.started.push({ when, data: node.buffer!.getChannelData(), target: node.target! }),
      stop: () => undefined,
    };
    return node;
  }
}

const RATE = 48000;
const ramp = (sign: number): Pcm16 => ({ sampleRate: RATE, channels: [Int16Array.from({ length: 10 * RATE }, (_v, i) => sign * (i % 30000))] });
const dry = ramp(1);
const wet = ramp(-1);
const players: Player[] = [];

function setup(withWet = true): { player: Player; ctx: FakeContext } {
  const ctx = new FakeContext();
  const player = new Player(() => ctx as unknown as AudioContext);
  player.setTrack({ dry, wet: withWet ? wet : null });
  players.push(player);
  return { player, ctx };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 130));
const START = 0.04;

afterEach(() => {
  for (const p of players.splice(0)) p.pause();
});

describe('player', () => {
  test('the playhead follows the audio clock, minus the output delay, and nothing else', async () => {
    const { player, ctx } = setup();
    await player.play();
    expect(player.currentTime).toBe(0);
    ctx.currentTime += START + 1.25;
    expect(player.currentTime).toBeCloseTo(1.25, 4);
    await new Promise((r) => setTimeout(r, 40));
    expect(player.currentTime).toBeCloseTo(1.25, 4);
    ctx.outputLatency = 0.2; // e.g. Bluetooth headphones: never jumps backwards
    expect(player.currentTime).toBeCloseTo(1.25, 4);
    ctx.currentTime += 1;
    expect(player.currentTime).toBeCloseTo(2.05, 4);
  });

  test('pause freezes, resume continues from there, seek jumps', async () => {
    const { player, ctx } = setup();
    await player.play();
    ctx.currentTime += START + 1.5;
    player.pause();
    ctx.currentTime += 3;
    expect(player.currentTime).toBeCloseTo(1.5, 4);
    await player.play();
    ctx.currentTime += START + 0.1;
    expect(player.currentTime).toBeCloseTo(1.6, 4);
    player.seek(7 * RATE);
    expect(player.currentTime).toBe(7);
    expect(player.playing).toBe(true);
    ctx.currentTime += START + 0.5;
    expect(player.currentTime).toBeCloseTo(7.5, 4);
  });

  test('chunks follow each other on the exact sample', async () => {
    const { player, ctx } = setup(false);
    await player.play();
    ctx.currentTime += 5;
    await tick();
    const chunks = ctx.started;
    expect(chunks.length).toBe(5);
    let next = 0;
    for (const c of chunks) {
      expect(Math.round((c.when - chunks[0].when) * RATE)).toBe(next);
      expect(c.data[0]).toBe(dry.channels[0][next] / 32768);
      next += c.data.length;
    }
    expect(next).toBe(10 * RATE);
  });

  test('original and radio version run in step; toggling only glides their volumes', async () => {
    const { player, ctx } = setup();
    await player.play();
    const [, dryGain, wetGain] = ctx.gains;
    const starts = (g: FakeGain): number[] => ctx.started.filter((s) => s.target === g).map((s) => s.when);
    expect(starts(wetGain)).toEqual(starts(dryGain));
    expect([dryGain.gain.value, wetGain.gain.value]).toEqual([1, 0]);
    const queued = ctx.started.length;
    player.setMix(0.7);
    expect(dryGain.gain.value).toBeCloseTo(0.3, 9);
    expect(wetGain.gain.ramps[0][1] - ctx.currentTime).toBeGreaterThan(0.02); // a glide, not a jump
    expect(ctx.started.length).toBe(queued);
    expect(player.playing).toBe(true);
  });

  test('when the radio version arrives during playback it joins at the same sample', async () => {
    const { player, ctx } = setup(false);
    await player.play();
    const first = ctx.started[0].when;
    ctx.currentTime += START + 1;
    const before = ctx.started.length;
    player.setWet(wet);
    const joined = ctx.started[before];
    expect(joined.data[0]).toBe(dry.channels[0][Math.round((joined.when - first) * RATE)] / 32768);
    expect(player.currentTime).toBeCloseTo(1, 4);
  });

  test('a speed change while playing carries on from the same moment, with no gap and no repeat', async () => {
    const { player, ctx } = setup();
    await player.play();
    const first = ctx.started[0].when;
    ctx.currentTime += START + 3;
    const before = ctx.started.length;
    player.swapTrack({ dry: wet, wet: null }, 2 * RATE, 1 / 1.5);
    const joined = ctx.started[before];
    const moment = Math.round(((joined.when - first) * RATE) / 1.5);
    expect(joined.data[0]).toBe(wet.channels[0][moment] / 32768);
    expect(player.playing).toBe(true);
    expect(player.currentTime).toBeCloseTo(2, 4);
    ctx.currentTime += START + 1;
    expect(player.currentTime).toBeCloseTo(2 + START / 1.5 + 1, 3);
  });

  test('stops at the end, and play starts over', async () => {
    const { player, ctx } = setup();
    await player.play();
    ctx.currentTime += 30;
    await tick();
    expect(player.playing).toBe(false);
    expect(player.currentTime).toBe(10);
    await player.play();
    expect(player.currentTime).toBe(0);
  });
});
