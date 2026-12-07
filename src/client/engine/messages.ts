// Message protocol between AudioClient (page) and audio-worker.ts.
import type { ClipRange } from '../../shared/edits.ts';
import type { RadioSettings } from '../../shared/radio.ts';
import type { SceneSettings } from '../../shared/scene.ts';
import type { SpeedSettings } from '../../shared/speed.ts';
import type { VisualData } from '../../shared/visual.ts';
import type { Pcm16 } from '../../shared/wav.ts';

/** What goes into a video. The same settings drive the preview and both exporters. */
export interface ExportContent {
  readonly scene: SceneSettings;
  readonly clips: readonly ClipRange[];
  readonly radio: RadioSettings;
  readonly speed: SpeedSettings;
}

export type HardwareAcceleration = 'prefer-software' | 'no-preference';

export interface ExportJobRequest extends ExportContent {
  readonly type: 'export';
  readonly job: number;
  readonly artwork: ImageBitmap | null;
  /** Background video file, shown instead of `artwork`. */
  readonly video: Blob | null;
  readonly trademark: ImageBitmap | null;
  readonly hardwareAcceleration: HardwareAcceleration;
}

export type WorkerRequest =
  | { readonly type: 'load'; readonly source: Pcm16 }
  /** Prepares an edit at a speed; a newer revision makes older ones pointless, and they are dropped. */
  | { readonly type: 'render'; readonly revision: number; readonly clips: readonly ClipRange[]; readonly speed: SpeedSettings; readonly radio: RadioSettings }
  /** Describes the current edit at another radio setting (for the waves). */
  | { readonly type: 'analyse'; readonly revision: number; readonly radio: RadioSettings }
  | ExportJobRequest
  | { readonly type: 'cancel-export'; readonly job: number };

export type WorkerReply =
  | { readonly type: 'peaks'; readonly peaks: Uint8Array }
  | { readonly type: 'dry'; readonly revision: number; readonly audio: Pcm16 }
  | { readonly type: 'wet'; readonly revision: number; readonly audio: Pcm16 }
  | { readonly type: 'visual'; readonly revision: number; readonly mix: number; readonly visual: VisualData }
  | { readonly type: 'render-error'; readonly revision: number; readonly error: string }
  | { readonly type: 'export-progress'; readonly job: number; readonly done: number; readonly total: number }
  | { readonly type: 'export-done'; readonly job: number; readonly mp4: ArrayBuffer }
  | { readonly type: 'export-error'; readonly job: number; readonly error: string; readonly cancelled: boolean };

const MAX_RECENT = 3;

/** Wave data by radio share: the original (0) is always kept for the toggle, plus the last few settings. */
export function keepRecent(visuals: ReadonlyArray<readonly [number, VisualData]>): ReadonlyArray<readonly [number, VisualData]> {
  return [...visuals.filter(([mix]) => mix === 0).slice(-1), ...visuals.filter(([mix]) => mix !== 0).slice(-MAX_RECENT)];
}
