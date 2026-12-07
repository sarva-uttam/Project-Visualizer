// Editing actions of the timeline and their toolbar: split, cut, undo, redo.
import { commit, cutRange, editedLength, placeClips, redo, splitAt, trimClip, undo, type Clip, type ClipEdge, type EditHistory } from '../shared/edits.ts';
import { clamp } from '../shared/math.ts';
import { formatTime, h } from './dom.ts';
import { heardRate, type AppState, type Store } from './state.ts';

export interface EditHooks {
  playhead(): number;
  seek(samples: number): void;
  /** The clips changed; the playhead belongs at `position` (samples) on the new timeline. */
  edited(clips: readonly Clip[], position: number): void;
}

export class EditTools {
  private readonly store: Store;
  private readonly hooks: EditHooks;
  private readonly message = h('span', { class: 'edit-message', role: 'status', id: 'edit-message' });
  private readonly cutButton: HTMLButtonElement;
  private readonly splitButton: HTMLButtonElement;
  private readonly undoButton: HTMLButtonElement;
  private readonly redoButton: HTMLButtonElement;

  constructor(root: HTMLElement, store: Store, hooks: EditHooks, onZoom: (zoom: number) => void) {
    this.store = store;
    this.hooks = hooks;
    const button = (id: string, label: string, title: string, action: () => void): HTMLButtonElement => h('button', { class: 'button small', id, title, onclick: action }, label);
    this.splitButton = button('split', 'Split at playhead', 'Divide the clip in two (S)', () => this.split());
    this.cutButton = button('cut', 'Cut selection', 'Remove the selected audio and close the gap (Delete)', () => this.cut());
    this.undoButton = button('undo', 'Undo', 'Undo (Ctrl+Z)', () => this.undo());
    this.redoButton = button('redo', 'Redo', 'Redo (Ctrl+Shift+Z)', () => this.redo());
    const zoom = h('input', { id: 'zoom', type: 'range', min: 0, max: 1, step: 0.01, value: 0, oninput: (e: Event) => onZoom(Number((e.target as HTMLInputElement).value)) });
    root.replaceChildren(this.splitButton, this.cutButton, this.undoButton, this.redoButton, this.message, h('label', { class: 'zoom' }, 'Zoom', zoom));
    store.subscribe((s, previous) => {
      if (s.project?.id !== previous.project?.id) zoom.value = '0';
      this.paint(s);
    });
    this.paint(store.state);
  }

  split(): void {
    const { edits } = this.store.state;
    const next = splitAt(edits.present, this.hooks.playhead(), crypto.randomUUID());
    if (next === edits.present) this.say('Move the playhead further inside a clip to split it.');
    else this.apply(commit(edits, next), this.hooks.playhead(), 'Split into two clips.');
  }

  cut(): void {
    const { edits, selection } = this.store.state;
    if (!selection) {
      this.say('Drag across the waveform to select what to cut.');
      return;
    }
    const next = cutRange(edits.present, selection.start, selection.end, () => crypto.randomUUID());
    if (next === edits.present) this.say('At least half a second of audio has to stay.');
    else this.apply(commit(edits, next), selection.start, `Cut ${this.seconds(selection.end - selection.start)}.`);
  }

  trim(id: string, edge: ClipEdge, sourcePosition: number): void {
    const { edits, project } = this.store.state;
    if (!project) return;
    const next = trimClip(edits.present, id, edge, sourcePosition, Math.round(project.duration * project.sampleRate));
    const clip = placeClips(next).find((c) => c.id === id);
    if (next === edits.present || !clip) return;
    const change = editedLength(next) - editedLength(edits.present);
    this.apply(commit(edits, next), edge === 'start' ? clip.at : clip.at + clip.end - clip.start, `${change < 0 ? 'Trimmed' : 'Restored'} ${this.seconds(Math.abs(change))}.`);
  }

  undo(): void {
    this.step(undo(this.store.state.edits), 'Undone.');
  }

  redo(): void {
    this.step(redo(this.store.state.edits), 'Redone.');
  }

  /** Moves the playhead by `seconds`; with `select`, stretches the selection along. */
  nudge(seconds: number, select: boolean): void {
    const { edits, selection } = this.store.state;
    const from = this.hooks.playhead();
    const to = clamp(Math.round(from + seconds * heardRate(this.store.state)), 0, editedLength(edits.present));
    if (select) {
      const anchor = selection ? (Math.abs(selection.start - from) < Math.abs(selection.end - from) ? selection.end : selection.start) : Math.round(from);
      this.store.update({ selection: anchor === to ? null : { start: Math.min(anchor, to), end: Math.max(anchor, to) } });
    }
    this.hooks.seek(to);
  }

  private step(next: EditHistory, text: string): void {
    if (next !== this.store.state.edits) this.apply(next, Math.min(this.hooks.playhead(), editedLength(next.present)), text);
  }

  private apply(edits: EditHistory, position: number, text: string): void {
    this.store.update({ edits, selection: null });
    this.hooks.edited(edits.present, Math.round(position));
    this.say(text);
  }

  private seconds(samples: number): string {
    return `${(samples / heardRate(this.store.state)).toFixed(2)} s`;
  }

  say(text: string): void {
    this.message.textContent = text;
  }

  private paint(s: AppState): void {
    this.cutButton.disabled = !s.selection;
    this.cutButton.classList.toggle('ready', s.selection !== null);
    this.undoButton.disabled = s.edits.past.length === 0;
    this.redoButton.disabled = s.edits.future.length === 0;
    if (!s.selection || !s.project) return;
    const [a, b] = [s.selection.start / heardRate(s), s.selection.end / heardRate(s)];
    this.message.textContent = `Selected ${formatTime(a)} – ${formatTime(b)} (${(b - a).toFixed(2)} s)`;
  }
}
