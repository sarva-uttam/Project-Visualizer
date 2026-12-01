// Renders the processed conversation: each assigned turn is run through its
// speaker's FFmpeg chain (with padding for context), level-matched to the
// original, peak-limited and crossfaded back into the untouched original.
import type { PcmAudio } from '../../src/shared/wav.ts';
import type { Segment } from '../../src/shared/segments.ts';
import type { Speaker, VoiceShift } from '../../src/shared/speakers.ts';
import { ffmpeg, interleaveF32, deinterleaveF32 } from '../ffmpeg.ts';
import { planSpeaker } from './filters.ts';
import {
  activeRms,
  activeRmsMulti,
  blendContributions,
  estimateF0,
  fitLength,
  limitPeaks,
  matchGain,
  scale,
  type Contribution,
  type Range,
} from './dsp.ts';

const PAD_SECONDS = 0.25;
const MAX_PARALLEL_JOBS = 4;
const CACHE_MAX_SAMPLES = 48000 * 60 * 20; // ~20 min of mono processed audio

export interface SpeakerAnalysis {
  readonly speakerId: string;
  readonly detectedF0: number | null;
  readonly shift: VoiceShift | null;
  readonly processed: boolean;
}

export interface ProcessedResult {
  readonly channels: Float32Array[];
  readonly analysis: SpeakerAnalysis[];
  readonly processedTurns: number;
}

/** Small LRU of processed slices keyed by (filter, slice bounds). */
export class SliceCache {
  private readonly entries = new Map<string, Float32Array[]>();
  private samples = 0;
  get(key: string): Float32Array[] | undefined {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
    }
    return hit;
  }
  set(key: string, value: Float32Array[]): void {
    this.entries.set(key, value);
    this.samples += value.reduce((n, c) => n + c.length, 0);
    for (const [k, v] of this.entries) {
      if (this.samples <= CACHE_MAX_SAMPLES) break;
      this.entries.delete(k);
      this.samples -= v.reduce((n, c) => n + c.length, 0);
    }
  }
}

interface Job {
  readonly segment: Segment;
  readonly filter: string;
}

export async function renderProcessed(
  original: PcmAudio,
  mono: Float32Array,
  speakers: readonly Speaker[],
  segments: readonly Segment[],
  cache: SliceCache,
): Promise<ProcessedResult> {
  const sr = original.sampleRate;
  const usable = segments.filter((s) => s.speakerId !== null && !s.overlap);
  const analysis: SpeakerAnalysis[] = [];
  const filters = new Map<string, string>();
  for (const speaker of speakers) {
    const ranges: Range[] = usable.filter((s) => s.speakerId === speaker.id).map((s) => [s.start, s.end]);
    const detectedF0 = speaker.role === 'guest' && ranges.length > 0 ? estimateF0(mono, sr, ranges) : null;
    const plan = planSpeaker(speaker, { f0: detectedF0, speechLevelDb: speechLevelDb(mono, sr, ranges), sampleRate: sr });
    if (plan.filter) filters.set(speaker.id, plan.filter);
    analysis.push({ speakerId: speaker.id, detectedF0, shift: plan.shift, processed: plan.filter !== null });
  }
  const jobs: Job[] = usable.flatMap((segment) => {
    const filter = filters.get(segment.speakerId ?? '');
    return filter ? [{ segment, filter }] : [];
  });
  const contributions = await mapLimited(jobs, MAX_PARALLEL_JOBS, (job) => processTurn(original, job, cache));
  return { channels: blendContributions(original.channels, contributions, sr), analysis, processedTurns: jobs.length };
}

function speechLevelDb(mono: Float32Array, sr: number, ranges: readonly Range[]): number {
  let sum = 0;
  let weight = 0;
  for (const [a, b] of ranges) {
    const rms = activeRms(mono, Math.round(a * sr), Math.round(b * sr), sr);
    if (rms > 0) {
      sum += rms * rms * (b - a);
      weight += b - a;
    }
  }
  return weight > 0 ? 10 * Math.log10(sum / weight) : -24;
}

async function processTurn(original: PcmAudio, job: Job, cache: SliceCache): Promise<Contribution> {
  const sr = original.sampleRate;
  const total = original.channels[0].length;
  const start = Math.round(job.segment.start * sr);
  const end = Math.round(job.segment.end * sr);
  const sliceStart = Math.max(0, start - Math.round(PAD_SECONDS * sr));
  const sliceEnd = Math.min(total, end + Math.round(PAD_SECONDS * sr));
  const key = `${job.filter}|${sliceStart}|${sliceEnd}|${start}|${end}`;
  const cached = cache.get(key);
  if (cached) return { channels: cached, sliceStart, start, end };

  const channelCount = original.channels.length;
  const { stdout } = await ffmpeg(
    [
      '-f', 'f32le', '-ar', String(sr), '-ac', String(channelCount), '-i', 'pipe:0',
      '-af', job.filter,
      '-f', 'f32le', '-ar', String(sr), '-ac', String(channelCount), 'pipe:1',
    ],
    interleaveF32(original.channels, sliceStart, sliceEnd),
  );
  const raw = fitLength(deinterleaveF32(stdout, channelCount), sliceEnd - sliceStart);
  const originalSlice = original.channels.map((c) => c.subarray(sliceStart, sliceEnd));
  const gain = matchGain(
    activeRmsMulti(originalSlice, start - sliceStart, end - sliceStart, sr),
    activeRmsMulti(raw, start - sliceStart, end - sliceStart, sr),
  );
  const processed = limitPeaks(scale(raw, gain), sr);
  cache.set(key, processed);
  return { channels: processed, sliceStart, start, end };
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
