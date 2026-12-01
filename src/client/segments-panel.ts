// Turn list plus the timeline toolbar (mark / split / delete at the playhead).
import {
  addSegment,
  assignSpeaker,
  deleteSegment,
  segmentAt,
  setOverlap,
  setSegmentBounds,
  splitSegment,
} from '../shared/segments.ts';
import { formatTime, h } from './dom.ts';
import { speakerColor, type AppState, type Store } from './state.ts';
import { checkbox } from './speakers-panel.ts';

export class SegmentsPanel {
  private listKey = '';
  private toolbarKey = '';
  private readonly root: HTMLElement;
  private readonly toolbar: HTMLElement;
  private readonly store: Store;
  private readonly getTime: () => number;
  private readonly seek: (t: number) => void;
  private readonly newId: () => string;

  constructor(
    root: HTMLElement,
    toolbar: HTMLElement,
    store: Store,
    getTime: () => number,
    seek: (t: number) => void,
    newId: () => string,
  ) {
    this.root = root;
    this.toolbar = toolbar;
    this.store = store;
    this.getTime = getTime;
    this.seek = seek;
    this.newId = newId;
    store.subscribe((s) => this.render(s));
    this.render(store.state);
  }

  private get duration(): number {
    return this.store.state.project?.duration ?? 0;
  }

  /** "M": first press sets a start mark, second press creates the turn. */
  markAtPlayhead(): void {
    const t = this.getTime();
    const { markIn } = this.store.state;
    if (markIn === null) {
      this.store.update({ markIn: t });
      return;
    }
    const id = this.newId();
    this.store.update((s) => {
      const segments = addSegment(s.segments, { id, start: markIn, end: t, speakerId: s.markSpeakerId }, this.duration);
      return { segments, markIn: null, selectedId: segments.some((x) => x.id === id) ? id : s.selectedId };
    });
  }

  splitAtPlayhead(): void {
    const t = this.getTime();
    const target = segmentAt(this.store.state.segments, t);
    if (!target) return;
    this.store.update((s) => ({ segments: splitSegment(s.segments, target.id, t, this.newId()) }));
  }

  deleteSelected(): void {
    const id = this.store.state.selectedId;
    if (id) this.store.update((s) => ({ segments: deleteSegment(s.segments, id), selectedId: null }));
  }

  private render(state: AppState): void {
    this.renderToolbar(state);
    const key = JSON.stringify([state.segments, state.speakers.map((s) => [s.id, s.name]), state.selectedId]);
    if (key === this.listKey) return;
    this.listKey = key;
    const rows = state.segments.map((seg, i) => this.row(state, seg.id, i));
    this.root.replaceChildren(
      h('h2', {}, `Turns (${state.segments.length})`),
      state.segments.length === 0
        ? h('p', { class: 'hint' }, 'Drag across the timeline to mark a turn, or press M at the start and again at the end while playing. Unmarked audio keeps its original voice.')
        : h('div', { class: 'turn-list' }, ...rows),
    );
  }

  private renderToolbar(state: AppState): void {
    const key = JSON.stringify([state.speakers.map((s) => [s.id, s.name]), state.markSpeakerId, state.markIn, state.selectedId]);
    if (key === this.toolbarKey) return;
    this.toolbarKey = key;
    this.toolbar.replaceChildren(
      h('label', {}, 'Mark as '),
      h(
        'select',
        {
          id: 'mark-speaker',
          'aria-label': 'Speaker for new turns',
          onchange: (e: Event) => {
            const v = (e.target as HTMLSelectElement).value;
            this.store.update({ markSpeakerId: v === '' ? null : v });
          },
        },
        ...speakerOptions(state, state.markSpeakerId),
      ),
      h('button', { class: 'button small', id: 'mark-btn', onclick: () => this.markAtPlayhead() }, state.markIn === null ? 'Start turn here (M)' : 'End turn here (M)'),
      h('button', { class: 'button small', onclick: () => this.splitAtPlayhead() }, 'Split at playhead (S)'),
      h('button', { class: 'button small', disabled: !state.selectedId, onclick: () => this.deleteSelected() }, 'Delete turn (Del)'),
      h('span', { class: 'hint' }, 'Drag on the timeline to add a turn · drag a turn edge to adjust it'),
    );
  }

  private row(state: AppState, id: string, index: number): HTMLElement {
    const seg = state.segments.find((s) => s.id === id)!;
    const bound = (edge: 'start' | 'end') =>
      h('input', {
        type: 'number',
        step: 0.01,
        min: 0,
        max: this.duration,
        value: seg[edge].toFixed(2),
        'aria-label': `Turn ${index + 1} ${edge}`,
        onchange: (e: Event) => {
          const v = Number((e.target as HTMLInputElement).value);
          if (Number.isFinite(v)) this.store.update((s) => ({ segments: setSegmentBounds(s.segments, id, { [edge]: v }, this.duration) }));
          this.listKey = ''; // re-render with the clamped value
          this.render(this.store.state);
        },
      });
    return h(
      'div',
      {
        class: `turn ${seg.id === state.selectedId ? 'selected' : ''}`,
        'data-turn': index,
        onclick: (e: Event) => {
          if ((e.target as HTMLElement).closest('input,select,button,label')) return;
          this.store.update({ selectedId: id });
          this.seek(seg.start);
        },
      },
      h('span', { class: 'swatch', style: `background:${speakerColor(state.speakers, seg.speakerId)}` }),
      h('span', { class: 'turn-index' }, `${index + 1}`),
      bound('start'),
      h('span', {}, '–'),
      bound('end'),
      h(
        'select',
        {
          'aria-label': `Turn ${index + 1} speaker`,
          onchange: (e: Event) => {
            const v = (e.target as HTMLSelectElement).value;
            this.store.update((s) => ({ segments: assignSpeaker(s.segments, id, v === '' ? null : v) }));
          },
        },
        ...speakerOptions(state, seg.speakerId),
      ),
      checkbox('Overlap: keep original', seg.overlap, (v) => this.store.update((s) => ({ segments: setOverlap(s.segments, id, v) }))),
      h('span', { class: 'hint' }, formatTime(seg.end - seg.start)),
    );
  }
}

function speakerOptions(state: AppState, selected: string | null): HTMLOptionElement[] {
  return [
    h('option', { value: '', selected: selected === null }, 'Unassigned (original)'),
    ...state.speakers.map((s) => h('option', { value: s.id, selected: s.id === selected }, s.name)),
  ];
}
