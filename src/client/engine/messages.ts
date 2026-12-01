// Message protocol between BrowserEngine (page) and browser-worker.ts.
import type { SceneSettings } from '../../shared/scene.ts';

export type WorkerRequest =
  | { readonly id: number; readonly type: 'load'; readonly sampleRate: number; readonly channels: Float32Array[] }
  | {
      readonly id: number;
      readonly type: 'export';
      readonly scene: SceneSettings;
      readonly artwork: ImageBitmap | null;
      readonly trademark: ImageBitmap | null;
      readonly hardwareAcceleration: 'prefer-software' | 'no-preference';
    }
  | { readonly id: number; readonly type: 'cancel-export' };

export interface LoadResult {
  readonly wav: ArrayBuffer;
  readonly peaks: ArrayBuffer;
  readonly visual: ArrayBuffer;
}

export interface ExportResult {
  readonly mp4: ArrayBuffer;
}

export type WorkerReply =
  | { readonly id: number; readonly kind: 'ok'; readonly result: unknown }
  | { readonly id: number; readonly kind: 'error'; readonly error: string; readonly cancelled?: boolean }
  | { readonly id: number; readonly kind: 'progress'; readonly done: number; readonly total: number };
