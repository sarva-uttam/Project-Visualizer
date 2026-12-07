// The editor talks to one Engine for decoding and MP4 export. `npm start` uses
// the local Node/FFmpeg server; the GitHub Pages build stays in the browser.
// Editing, the radio effect and the waves run in the page for both.
import type { VideoDetails } from '../../shared/background-video.ts';
import type { Pcm16 } from '../../shared/wav.ts';
import type { ExportJob, ImageKind, ProjectInfo } from '../api.ts';
import type { ExportContent } from './messages.ts';

export interface EngineProject {
  readonly info: ProjectInfo;
  /** The decoded recording. Edits refer to it by sample position. */
  readonly source: Pcm16;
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
  /** Stores a background video this browser can decode, in place of the artwork image. */
  setVideo(file: File, details: VideoDetails): Promise<ProjectInfo>;
  clearImage(kind: ImageKind): Promise<ProjectInfo>;
  startExport(content: ExportContent, onUpdate: (update: ExportUpdate) => void): Promise<ExportHandle>;
}
