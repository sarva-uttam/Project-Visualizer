// Application state with immutable updates and simple subscriptions.
import type { Segment } from '../shared/segments.ts';
import { defaultSpeakers, type Speaker } from '../shared/speakers.ts';
import { DEFAULT_SCENE, type SceneSettings } from '../shared/scene.ts';
import type { ProjectInfo, SpeakerAnalysis } from './api.ts';

export type ListenSource = 'processed' | 'original';

export interface RenderState {
  readonly status: 'idle' | 'pending' | 'ready' | 'error';
  readonly version: number | null;
  readonly analysis: readonly SpeakerAnalysis[];
  readonly error: string | null;
}

export interface AppState {
  readonly project: ProjectInfo | null;
  readonly speakers: readonly Speaker[];
  readonly segments: readonly Segment[];
  readonly scene: SceneSettings;
  readonly selectedId: string | null;
  readonly listen: ListenSource;
  readonly render: RenderState;
  /** Speaker that newly marked turns are assigned to (null = unassigned). */
  readonly markSpeakerId: string | null;
  readonly markIn: number | null;
}

export const initialState: AppState = {
  project: null,
  speakers: defaultSpeakers(),
  segments: [],
  scene: DEFAULT_SCENE,
  selectedId: null,
  listen: 'processed',
  render: { status: 'idle', version: null, analysis: [], error: null },
  markSpeakerId: 'host',
  markIn: null,
};

type Listener = (state: AppState, previous: AppState) => void;

export class Store {
  private current: AppState;
  private readonly listeners = new Set<Listener>();

  constructor(initial: AppState) {
    this.current = initial;
  }

  get state(): AppState {
    return this.current;
  }

  update(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
    const previous = this.current;
    const changes = typeof patch === 'function' ? patch(previous) : patch;
    this.current = { ...previous, ...changes };
    for (const listener of this.listeners) listener(this.current, previous);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const GUEST_COLORS = ['#4FC3F7', '#BA68C8', '#81C784', '#FF8A65', '#F06292', '#9575CD'];
export const HOST_COLOR = '#F5A524';
export const UNASSIGNED_COLOR = '#8A8F98';

export function speakerColor(speakers: readonly Speaker[], speakerId: string | null): string {
  if (speakerId === null) return UNASSIGNED_COLOR;
  if (speakerId === 'host') return HOST_COLOR;
  const guests = speakers.filter((s) => s.role === 'guest');
  const index = guests.findIndex((s) => s.id === speakerId);
  return index < 0 ? UNASSIGNED_COLOR : GUEST_COLORS[index % GUEST_COLORS.length];
}

export function speakerName(speakers: readonly Speaker[], speakerId: string | null): string {
  if (speakerId === null) return 'Unassigned';
  return speakers.find((s) => s.id === speakerId)?.name || 'Unknown';
}
