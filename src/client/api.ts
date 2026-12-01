// Client for the local server API.
import type { SceneSettings } from '../shared/scene.ts';
import { deserializeVisual, type VisualData } from '../shared/visual.ts';

export interface ProjectInfo {
  readonly id: string;
  readonly filename: string;
  readonly duration: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly artwork: ImageInfo | null;
  readonly trademark: ImageInfo | null;
}

export interface ImageInfo {
  readonly version: number;
  readonly width: number;
  readonly height: number;
}

export type ImageKind = 'artwork' | 'trademark';

export interface ExportJob {
  readonly id: string;
  readonly status: 'running' | 'encoding' | 'done' | 'failed' | 'cancelled';
  readonly framesDone: number;
  readonly totalFrames: number;
  readonly error: string | null;
  readonly downloadName: string;
}

const CLIENT_HEADERS = { 'x-cv-client': '1' };

async function call<T>(method: string, path: string, body?: BodyInit, contentType?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      body,
      headers: { ...CLIENT_HEADERS, ...(contentType ? { 'content-type': contentType } : {}) },
    });
  } catch {
    throw new Error('Cannot reach the local server. Is "npm start" still running?');
  }
  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(payload?.error ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function binary(path: string): Promise<ArrayBuffer> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Could not load ${path} (${res.status})`);
  return res.arrayBuffer();
}

const project = (id: string): string => `/api/projects/${encodeURIComponent(id)}`;

export const api = {
  uploadAudio: (file: File): Promise<ProjectInfo> =>
    call('POST', `/api/projects?filename=${encodeURIComponent(file.name)}`, file, 'application/octet-stream'),
  originalVisual: async (id: string): Promise<VisualData> => deserializeVisual(await binary(`${project(id)}/visual-original`)),
  peaks: async (id: string): Promise<Uint8Array> => new Uint8Array(await binary(`${project(id)}/peaks`)),
  uploadImage: (id: string, kind: ImageKind, file: File): Promise<ProjectInfo> => call('PUT', `${project(id)}/${kind}`, file, 'application/octet-stream'),
  clearImage: (id: string, kind: ImageKind): Promise<ProjectInfo> => call('DELETE', `${project(id)}/${kind}`),
  startExport: (id: string, scene: SceneSettings): Promise<ExportJob> => call('POST', `${project(id)}/export`, JSON.stringify({ scene }), 'application/json'),
  exportStatus: (jobId: string): Promise<ExportJob> => call('GET', `/api/exports/${encodeURIComponent(jobId)}`),
  cancelExport: (jobId: string): Promise<ExportJob> => call('DELETE', `/api/exports/${encodeURIComponent(jobId)}`),
  originalUrl: (id: string): string => `${project(id)}/original.wav`,
  imageUrl: (id: string, kind: ImageKind, version: number): string => `${project(id)}/${kind}?v=${version}`,
  exportFileUrl: (jobId: string): string => `/api/exports/${encodeURIComponent(jobId)}/file`,
};
