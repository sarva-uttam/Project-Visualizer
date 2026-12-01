// The editor talks to one Engine. `npm start` uses the local Node/FFmpeg
// server; the GitHub Pages build does everything inside the browser.
import type { SceneSettings } from '../../shared/scene.ts';
import type { VisualData } from '../../shared/visual.ts';
import type { ExportJob, ImageKind, ProjectInfo } from '../api.ts';

export interface EngineProject {
  readonly info: ProjectInfo;
  /** The imported MP3, decoded; this is what plays and what the MP4 contains. */
  readonly audioUrl: string;
  readonly peaks: Uint8Array;
  /** Waveform data of that same audio. */
  readonly visual: VisualData;
}

export interface ExportUpdate extends ExportJob {
  /** Set once the MP4 is ready. */
  readonly downloadUrl: string | null;
}

export interface ExportHandle {
  cancel(): Promise<void>;
}

export interface Engine {
  readonly kind: 'local-server' | 'browser';
  /** Shown under the import box. */
  readonly privacyNote: string;
  /** null when MP4 export works here, otherwise a message explaining why not. */
  exportSupport(): Promise<string | null>;
  importAudio(file: File): Promise<EngineProject>;
  /** Stores the full-canvas artwork or the bottom-right trademark. */
  setImage(kind: ImageKind, file: File): Promise<{ readonly info: ProjectInfo; readonly url: string }>;
  clearImage(kind: ImageKind): Promise<ProjectInfo>;
  /** Exports the imported audio with the current scene. */
  startExport(scene: SceneSettings, onUpdate: (update: ExportUpdate) => void): Promise<ExportHandle>;
}
