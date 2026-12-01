// Host + guests: names and colours used to label turns on the timeline.
import { HOST_ID, newGuest, type Speaker } from '../shared/speakers.ts';
import { unassignSpeaker } from '../shared/segments.ts';
import { h } from './dom.ts';
import { speakerColor, type AppState, type Store } from './state.ts';

export class SpeakersPanel {
  private key = '';
  private readonly root: HTMLElement;
  private readonly store: Store;
  private readonly newId: () => string;

  constructor(root: HTMLElement, store: Store, newId: () => string) {
    this.root = root;
    this.store = store;
    this.newId = newId;
    store.subscribe((s) => this.render(s));
    this.render(store.state);
  }

  private rename(id: string, name: string): void {
    this.store.update((s) => ({ speakers: s.speakers.map((sp) => (sp.id === id ? { ...sp, name } : sp)) }));
  }

  private render(state: AppState): void {
    const counts = state.speakers.map((sp) => state.segments.filter((s) => s.speakerId === sp.id).length);
    const key = JSON.stringify([state.speakers, counts]);
    if (key === this.key) return;
    this.key = key;
    const guests = state.speakers.filter((s) => s.role === 'guest');
    this.root.replaceChildren(
      h('h2', {}, 'Speakers'),
      ...state.speakers.map((sp, i) => this.card(state, sp, counts[i])),
      h(
        'button',
        {
          class: 'button',
          onclick: () => this.store.update((s) => ({ speakers: [...s.speakers, newGuest(this.newId(), guests.length + 1)] })),
        },
        '+ Add guest',
      ),
    );
  }

  private card(state: AppState, sp: Speaker, turns: number): HTMLElement {
    return h(
      'div',
      { class: 'card', 'data-speaker': sp.id },
      h(
        'div',
        { class: 'card-head' },
        h('span', { class: 'swatch', style: `background:${speakerColor(state.speakers, sp.id)}` }),
        h('input', {
          class: 'name',
          value: sp.name,
          'aria-label': 'Speaker name',
          maxlength: 80,
          onchange: (e: Event) => this.rename(sp.id, (e.target as HTMLInputElement).value.trim() || sp.name),
        }),
        h('span', { class: 'role' }, sp.role === 'host' ? 'Host' : 'Guest'),
      ),
      h('p', { class: 'hint', 'data-status': sp.id }, turns === 0 ? 'No turns assigned' : `${turns} turn${turns === 1 ? '' : 's'} assigned`),
      sp.id === HOST_ID
        ? null
        : h(
            'button',
            {
              class: 'link danger',
              onclick: () =>
                this.store.update((s) => ({
                  speakers: s.speakers.filter((x) => x.id !== sp.id),
                  segments: unassignSpeaker(s.segments, sp.id),
                  markSpeakerId: s.markSpeakerId === sp.id ? HOST_ID : s.markSpeakerId,
                })),
            },
            'Remove guest',
          ),
    );
  }
}

export function checkbox(label: string, checked: boolean, onChange: (value: boolean) => void): HTMLElement {
  return h(
    'label',
    { class: 'check' },
    h('input', { type: 'checkbox', checked, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }),
    label,
  );
}
