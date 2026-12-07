// Application state with immutable updates and simple subscriptions.
import { newHistory, type EditHistory } from '../shared/edits.ts';
import { DEFAULT_RADIO, type RadioSettings } from '../shared/radio.ts';
import { DEFAULT_SCENE, type SceneSettings } from '../shared/scene.ts';
import { DEFAULT_SPEED, type SpeedSettings } from '../shared/speed.ts';
import type { ProjectInfo } from './api.ts';

const DEFAULT_SAMPLE_RATE = 48000;

/** A stretch of the edited timeline, in samples. Positions on it do not depend on the speed. */
export interface Selection {
  readonly start: number;
  readonly end: number;
}

export interface AppState {
  readonly project: ProjectInfo | null;
  readonly edits: EditHistory;
  readonly selection: Selection | null;
  readonly scene: SceneSettings;
  readonly radio: RadioSettings;
  readonly speed: SpeedSettings;
}

/** Samples of the edited timeline that go by in one second of the finished video. */
export const heardRate = (s: AppState): number => (s.project?.sampleRate ?? DEFAULT_SAMPLE_RATE) * s.speed.rate;

export const initialState: AppState = {
  project: null,
  edits: newHistory([]),
  selection: null,
  scene: DEFAULT_SCENE,
  radio: DEFAULT_RADIO,
  speed: DEFAULT_SPEED,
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
