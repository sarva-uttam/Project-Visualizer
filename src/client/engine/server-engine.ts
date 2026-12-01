// Engine backed by the local Node/FFmpeg server (`npm start`); wraps api.ts.
import { api, type ExportJob, type ImageKind, type ProjectInfo } from '../api.ts';
import type { Engine, EngineProject, ExportHandle, ExportUpdate } from './types.ts';
import type { SceneSettings } from '../../shared/scene.ts';

const POLL_MS = 400;

export class ServerEngine implements Engine {
  readonly kind = 'local-server' as const;
  readonly privacyNote = 'The file is decoded by a local server on this machine. Nothing is uploaded to the internet.';
  private projectId: string | null = null;

  private get id(): string {
    if (!this.projectId) throw new Error('Import an MP3 first.');
    return this.projectId;
  }

  async exportSupport(): Promise<string | null> {
    return null; // FFmpeg on the local server always encodes H.264 + AAC
  }

  async importAudio(file: File): Promise<EngineProject> {
    const info = await api.uploadAudio(file);
    this.projectId = info.id;
    const [peaks, visual] = await Promise.all([api.peaks(info.id), api.originalVisual(info.id)]);
    return { info, audioUrl: api.originalUrl(info.id), peaks, visual };
  }

  async setImage(kind: ImageKind, file: File): Promise<{ info: ProjectInfo; url: string }> {
    const info = await api.uploadImage(this.id, kind, file);
    const image = info[kind];
    return { info, url: image ? api.imageUrl(info.id, kind, image.version) : '' };
  }

  clearImage(kind: ImageKind): Promise<ProjectInfo> {
    return api.clearImage(this.id, kind);
  }

  async startExport(scene: SceneSettings, onUpdate: (u: ExportUpdate) => void): Promise<ExportHandle> {
    let job: ExportJob = await api.startExport(this.id, scene);
    let stopped = false;
    const emit = (j: ExportJob): void => onUpdate({ ...j, downloadUrl: j.status === 'done' ? api.exportFileUrl(j.id) : null });
    emit(job);
    const poll = async (): Promise<void> => {
      while (!stopped && (job.status === 'running' || job.status === 'encoding')) {
        await new Promise((r) => setTimeout(r, POLL_MS));
        job = await api.exportStatus(job.id);
        emit(job);
      }
    };
    void poll().catch((err: unknown) => {
      stopped = true;
      onUpdate({ ...job, status: 'failed', error: `Lost track of the export (${err instanceof Error ? err.message : String(err)}). Please export again.`, downloadUrl: null });
    });
    return {
      cancel: async () => {
        job = await api.cancelExport(job.id);
        emit(job);
      },
    };
  }
}
